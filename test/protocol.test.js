import test from "node:test";
import assert from "node:assert/strict";
import { createServer, ToolError, ERROR, SUPPORTED_VERSIONS } from "../lib/protocol.js";

const P = "io.modelcontextprotocol/";
const meta = (version = "2026-07-28") => ({ [`${P}protocolVersion`]: version, [`${P}clientCapabilities`]: {}, [`${P}clientInfo`]: { name: "test", version: "1" } });
const modern = (id, method, params = {}) => ({ jsonrpc: "2.0", id, method, params: { ...params, _meta: meta() } });
const legacy = (id, method, params) => ({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });

function server() {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const s = createServer({
    info: { name: "t", version: "9.9.9" },
    instructions: "Be careful.",
    tools: [
      {
        name: "echo",
        description: "Echo",
        inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
        run: async ({ text }) => ({ text: `you said ${text}`, data: { text } }),
      },
      { name: "refuse", description: "Always refuses", inputSchema: { type: "object" }, run: async () => { throw new ToolError("Not allowed: try something else."); } },
      { name: "crash", description: "Has a bug", inputSchema: { type: "object" }, run: async () => { throw new Error("secret internal detail /etc/passwd"); } },
      { name: "wait", description: "Waits", inputSchema: { type: "object" }, run: async (_, { signal }) => { await gate; return { text: signal.aborted ? "aborted" : "done" }; } },
    ],
  });
  return { ...s, release };
}

test("modern: discover lists every supported version and needs no handshake", async () => {
  const s = server();
  const { result } = await s.handle(modern("d1", "server/discover"));
  assert.equal(result.resultType, "complete");
  assert.deepEqual(result.supportedVersions, SUPPORTED_VERSIONS);
  assert.deepEqual(result.capabilities, { tools: {} });
  assert.equal(result.instructions, "Be careful.");
  assert.deepEqual(result._meta[`${P}serverInfo`], { name: "t", version: "9.9.9" });
});

test("modern: tools can be listed and called statelessly, in any order", async () => {
  const s = server();
  const call = await s.handle(modern(1, "tools/call", { name: "echo", arguments: { text: "hi" } }));
  assert.deepEqual(call.result.content, [{ type: "text", text: "you said hi" }]);
  assert.deepEqual(call.result.structuredContent, { text: "hi" });
  assert.equal(call.result.isError, false);
  assert.equal(call.result.resultType, "complete");

  const list = await s.handle(modern(2, "tools/list"));
  assert.deepEqual(list.result.tools.map((t) => t.name), ["echo", "refuse", "crash", "wait"]);
  assert.ok(list.result.tools.every((t) => !("run" in t)), "handlers are never sent to the client");
  assert.equal(list.result.cacheScope, "public");
});

test("modern: every request must carry its version and capabilities", async () => {
  const s = server();
  const noMeta = await s.handle(legacy(1, "tools/list"));
  assert.equal(noMeta.error.code, ERROR.invalidParams);
  assert.match(noMeta.error.message, /2026-07-28/);

  const noCaps = await s.handle({ jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: { [`${P}protocolVersion`]: "2026-07-28" } } });
  assert.equal(noCaps.error.code, ERROR.invalidParams);

  const future = await s.handle({ jsonrpc: "2.0", id: 3, method: "tools/list", params: { _meta: meta("2099-01-01") } });
  assert.equal(future.error.code, ERROR.unsupportedVersion);
  assert.deepEqual(future.error.data, { supported: SUPPORTED_VERSIONS, requested: "2099-01-01" });

  // A handshake-era version sent the modern way is not valid either: those versions need initialize.
  const mixed = await s.handle({ jsonrpc: "2.0", id: 4, method: "tools/list", params: { _meta: meta("2025-06-18") } });
  assert.equal(mixed.error.code, ERROR.unsupportedVersion);
});

test("legacy: initialize agrees a version, then requests work without _meta", async () => {
  const s = server();
  const init = await s.handle(legacy(0, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "old", version: "1" } }));
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.deepEqual(init.result.serverInfo, { name: "t", version: "9.9.9" });
  assert.equal(init.result.resultType, undefined, "older clients get the older result shape");
  assert.equal(await s.handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);

  assert.deepEqual((await s.handle(legacy(1, "ping"))).result, {});
  const list = await s.handle(legacy(2, "tools/list"));
  assert.equal(list.result.tools.length, 4);
  assert.equal(list.result._meta, undefined);
  const call = await s.handle(legacy(3, "tools/call", { name: "echo", arguments: { text: "yo" } }));
  assert.equal(call.result.content[0].text, "you said yo");
  assert.equal((await s.handle(legacy(4, "server/discover"))).error.code, ERROR.methodNotFound);
});

test("legacy: an unknown version is answered with the newest handshake version", async () => {
  const init = await server().handle(legacy(0, "initialize", { protocolVersion: "2023-01-01", capabilities: {} }));
  assert.equal(init.result.protocolVersion, "2025-11-25");
});

test("both eras can share one process", async () => {
  const s = server();
  await s.handle(legacy(0, "initialize", { protocolVersion: "2025-11-25", capabilities: {} }));
  const [old, fresh] = await Promise.all([s.handle(legacy(1, "tools/list")), s.handle(modern(2, "tools/list"))]);
  assert.equal(old.result.resultType, undefined);
  assert.equal(fresh.result.resultType, "complete");
  assert.equal((await s.handle(modern(3, "initialize", { protocolVersion: "2025-11-25" }))).error.code, ERROR.methodNotFound);
});

test("tool problems go back to the model; protocol problems are errors", async () => {
  const s = server();
  const invalid = await s.handle(modern(1, "tools/call", { name: "echo", arguments: { text: 5, more: true } }));
  assert.equal(invalid.result.isError, true);
  assert.equal(invalid.result.content[0].text, "Invalid input: text must be string, not integer; more is not a known option.");

  const refused = await s.handle(modern(2, "tools/call", { name: "refuse" }));
  assert.equal(refused.result.isError, true);
  assert.equal(refused.result.content[0].text, "Not allowed: try something else.");

  const crashed = await s.handle(modern(3, "tools/call", { name: "crash" }));
  assert.equal(crashed.result.isError, true);
  assert.doesNotMatch(JSON.stringify(crashed), /passwd|secret/, "internal details never reach the model");

  assert.equal((await s.handle(modern(4, "tools/call", { name: "nope" }))).error.code, ERROR.invalidParams);
  assert.equal((await s.handle(modern(5, "tools/call", { name: "echo", arguments: [] }))).error.code, ERROR.invalidParams);
  assert.equal((await s.handle(modern(6, "resources/list"))).error.code, ERROR.methodNotFound);
});

test("malformed messages", async () => {
  const s = server();
  assert.equal((await s.handle([])).error.code, ERROR.invalidRequest);
  assert.equal((await s.handle("hi")).error.code, ERROR.invalidRequest);
  assert.equal((await s.handle({ jsonrpc: "1.0", id: 1, method: "ping" })).error.code, ERROR.invalidRequest);
  assert.equal((await s.handle({ jsonrpc: "2.0", id: null, method: "tools/list" })).error.code, ERROR.invalidRequest);
  assert.equal((await s.handle({ jsonrpc: "2.0", id: {}, method: "tools/list" })).error.code, ERROR.invalidRequest);
  assert.equal((await s.handle({ jsonrpc: "2.0", id: 1, method: "tools/list", params: [1] })).error.code, ERROR.invalidParams);
  assert.equal((await s.handle({ jsonrpc: "2.0", id: 1 })).error.code, ERROR.invalidRequest);
  assert.equal(await s.handle({ jsonrpc: "2.0", id: 1, result: {} }), null, "a stray reply is ignored");
  assert.equal(await s.handle({ jsonrpc: "2.0", method: "notifications/whatever" }), null, "notifications are never answered");
  assert.equal(s.parseError().error.code, ERROR.parse);
});

test("a cancelled request is stopped and never answered", async () => {
  const s = server();
  const waiting = s.handle(modern("w1", "tools/call", { name: "wait" }));
  await new Promise((r) => setImmediate(r));
  assert.equal(s.running(), 1);

  const duplicate = await s.handle(modern("w1", "tools/list"));
  assert.equal(duplicate.error.code, ERROR.invalidRequest, "an id in use cannot be reused");
  assert.equal(s.running(), 1, "and the original keeps running");

  assert.equal(await s.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "w1" } }), null);
  s.release();
  assert.equal(await waiting, null);
  assert.equal(s.running(), 0);
  assert.equal(await s.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "unknown" } }), null);
});

test("tool definitions are checked when the server is built", () => {
  const tool = (name) => ({ name, description: "d", inputSchema: { type: "object" }, run: async () => ({ text: "" }) });
  assert.throws(() => createServer({ info: {}, tools: [tool("has space")] }), /Invalid tool name/);
  assert.throws(() => createServer({ info: {}, tools: [tool("a"), tool("a")] }), /Duplicate/);
});
