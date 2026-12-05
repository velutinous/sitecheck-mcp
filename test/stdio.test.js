// End to end: start the real server as a child process and talk to it the way a client does.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const bin = join(import.meta.dirname, "..", "bin", "sitecheck-mcp.js");
const P = "io.modelcontextprotocol/";
const meta = { [`${P}protocolVersion`]: "2026-07-28", [`${P}clientCapabilities`]: {}, [`${P}clientInfo`]: { name: "e2e", version: "1" } };

function project() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "sitecheck-e2e-")));
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "dist/index.html"), '<!doctype html><html lang="en"><head><title>Home</title></head><body><h1>Hi</h1><p>Lorem ipsum dolor sit amet</p></body></html>');
  return dir;
}

/** A minimal client: writes lines, collects replies by id. */
function client(env = {}) {
  const child = spawn(process.execPath, [bin], { cwd: project(), env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  const waiting = new Map();
  const unmatched = [];
  let buffer = "";
  let raw = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    raw += chunk;
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf("\n")) !== -1) {
      const message = JSON.parse(buffer.slice(0, i)); // throws if the server ever prints anything that is not JSON
      buffer = buffer.slice(i + 1);
      const resolve = waiting.get(message.id);
      if (resolve) (waiting.delete(message.id), resolve(message));
      else unmatched.push(message);
    }
  });
  const exited = new Promise((resolve) => child.on("close", resolve));
  return {
    write: (text) => child.stdin.write(text),
    request: (message) => new Promise((resolve) => (waiting.set(message.id, resolve), child.stdin.write(`${JSON.stringify(message)}\n`))),
    notify: (message) => child.stdin.write(`${JSON.stringify(message)}\n`),
    close: () => (child.stdin.end(), exited),
    unmatched,
    raw: () => raw,
  };
}

test("a modern client: discover, list, call, with no handshake", async () => {
  const c = client();
  const discover = await c.request({ jsonrpc: "2.0", id: "d", method: "server/discover", params: { _meta: meta } });
  assert.ok(discover.result.supportedVersions.includes("2026-07-28"));
  assert.equal(discover.result._meta[`${P}serverInfo`].name, "sitecheck-mcp");

  const list = await c.request({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: meta } });
  assert.deepEqual(list.result.tools.map((t) => t.name), ["scan_website", "check_build_folder"]);

  const call = await c.request({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "check_build_folder", arguments: { folder: "dist" }, _meta: meta } });
  assert.equal(call.result.isError, false);
  assert.equal(call.result.structuredContent.verdict, "Not ready");
  assert.match(call.result.content[0].text, /Placeholder text/);

  const outside = await c.request({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "check_build_folder", arguments: { folder: "/" }, _meta: meta } });
  assert.equal(outside.result.isError, true);
  assert.match(outside.result.content[0].text, /outside the folders/);

  assert.equal(await c.close(), 0, "closing stdin shuts the server down cleanly");
  assert.deepEqual(c.unmatched, []);
});

test("an older client: the initialize handshake still works", async () => {
  const c = client();
  const init = await c.request({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "old", version: "1" } } });
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal(init.result.serverInfo.name, "sitecheck-mcp");
  c.notify({ jsonrpc: "2.0", method: "notifications/initialized" });
  const list = await c.request({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(list.result.tools.length, 2);
  const call = await c.request({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "scan_website", arguments: { url: "http://127.0.0.1:1/" } } });
  assert.equal(call.result.isError, true);
  assert.match(call.result.content[0].text, /private or local network/);
  assert.equal(await c.close(), 0);
});

test("a real scan over the wire, against a local test site", async () => {
  const site = createServer((req, res) => res.writeHead(200, { "content-type": "text/html", "set-cookie": "sid=1" }).end("<!doctype html><title>t</title>"));
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  const c = client({ SITECHECK_ALLOW_INTERNAL: "1" });
  const call = await c.request({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "scan_website", arguments: { url: `http://127.0.0.1:${site.address().port}/` }, _meta: meta } });
  assert.equal(call.result.isError, false);
  assert.match(call.result.structuredContent.grade, /^[A-F]$/);
  assert.ok(call.result.structuredContent.findings.length > 0, "a bare http site has findings");
  await c.close();
  site.closeAllConnections?.();
  site.close();
});

test("framing: split chunks, blank lines, Windows line endings and bad JSON", async () => {
  const c = client();
  const line = JSON.stringify({ jsonrpc: "2.0", id: "split", method: "tools/list", params: { _meta: meta } });
  const got = new Promise((resolve) => {
    const timer = setInterval(() => {
      if (c.unmatched.some((m) => m.id === "split")) (clearInterval(timer), resolve());
    }, 10);
  });
  c.write("\n\n" + line.slice(0, 25));
  await new Promise((r) => setTimeout(r, 30));
  c.write(line.slice(25) + "\r\n");
  await got;
  c.write("this is not json\n");
  c.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const last = await c.request({ jsonrpc: "2.0", id: "after", method: "tools/list", params: { _meta: meta } });
  assert.equal(last.result.tools.length, 2, "the server keeps working after bad input");
  assert.equal(await c.close(), 0);
  const parse = c.unmatched.filter((m) => m.error?.code === -32700);
  assert.equal(parse.length, 1);
  assert.equal(c.unmatched.length, 2, "one reply for the split request, one parse error, nothing for the notification");
  for (const out of c.raw().trim().split("\n")) assert.doesNotThrow(() => JSON.parse(out));
});

test("a request still running when stdin closes is answered before exit", async () => {
  const c = client();
  const pending = c.request({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "check_build_folder", arguments: { folder: "dist" }, _meta: meta } });
  const code = await c.close();
  assert.equal(code, 0);
  assert.equal((await pending).result.structuredContent.pages, 1);
});
