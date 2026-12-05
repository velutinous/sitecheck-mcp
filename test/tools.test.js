import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTools } from "../lib/tools.js";
import { ToolError } from "../lib/protocol.js";
import { validate } from "../lib/schema.js";

const lookup = async (host) => {
  const table = { "example.test": ["93.184.216.34"], "intranet.test": ["10.0.0.8"], "bounce.test": ["93.184.216.34"] };
  if (!table[host]) throw new Error("ENOTFOUND");
  return table[host].map((address) => ({ address }));
};
const fakeScan = async (url) => {
  if (url.includes("bounce.test")) return { url: "http://intranet.test/admin", status: 200, grade: "A", points: 100, findings: [] };
  if (url.includes("down")) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
  return { url, status: 200, grade: "B", points: 80, findings: [{ id: "no-csp", severity: "high", title: "No Content-Security-Policy", detail: "Injected scripts can run.", fix: "Add a CSP header." }] };
};
const signal = () => new AbortController().signal;

function project() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "sitecheck-tools-")));
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "dist/index.html"), '<!doctype html><html lang="en"><head><title>Home</title><meta name="viewport" content="width=device-width"></head><body><h1>Hi</h1><a href="/missing.html">x</a></body></html>');
  mkdirSync(join(dir, "empty"));
  return dir;
}
const tools = (options = {}) => Object.fromEntries(createTools({ env: {}, cwd: project(), scan: fakeScan, lookup, ...options }).map((t) => [t.name, t]));

test("scan_website returns a readable summary and matching data", async () => {
  const { scan_website: tool } = tools();
  const { text, data } = await tool.run({ url: "example.test" }, { signal: signal() });
  assert.match(text, /^Security grade B \(80\/100\) for https:\/\/example\.test\//);
  assert.match(text, /\[HIGH\] No Content-Security-Policy\n  Why it matters: Injected scripts can run\.\n  Fix: Add a CSP header\./);
  assert.deepEqual(validate(tool.outputSchema, data), [], "the data matches the declared output schema");
});

test("scan_website reports whether the domain's email can be forged", async () => {
  const withEmail = (email) => async (url) => ({ ...(await fakeScan(url)), email });
  const run = async (email) => (await tools({ scan: withEmail(email) }).scan_website.run({ url: "example.test" }, { signal: signal() }));

  const exposed = await run({ domain: "example.test", mx: true, spf: null, dmarc: null });
  assert.equal(exposed.data.email.state, "exposed");
  assert.match(exposed.text, /\n\nEmail: Anyone can send email that appears to come from example\.test\./);

  const safe = await run({ domain: "example.test", mx: true, spf: { records: 1, all: "-" }, dmarc: { policy: "reject" } });
  assert.equal(safe.data.email.state, "protected");

  const unknown = await run(null);
  assert.equal(unknown.data.email.state, "unknown");
  assert.match(unknown.text, /could not be checked/);

  const old = await tools().scan_website.run({ url: "example.test" }, { signal: signal() });
  assert.equal(old.data.email, undefined, "a scanner without the email check is not reported as a failed lookup");
  assert.doesNotMatch(old.text, /Email:/);
  for (const { data } of [exposed, safe, unknown, old]) assert.deepEqual(validate(tools().scan_website.outputSchema, data), []);
});

test("scan_website can hand back ready-to-paste settings for the site's host", async () => {
  const findings = [
    { id: "no-hsts", severity: "medium", title: "No HSTS", fix: "Add it." },
    { id: "no-csp", severity: "medium", title: "No CSP", fix: "Add it." },
    { id: "cookie-not-secure", severity: "low", title: "Cookie", fix: "Add Secure." },
  ];
  const scan = async (url) => ({ url, status: 200, grade: "C", points: 70, findings });
  const tool = tools({ scan }).scan_website;

  const { text, data } = await tool.run({ url: "example.test", fix_for: "nginx" }, { signal: signal() });
  assert.deepEqual(data.fix, {
    host: "nginx",
    settings: 'add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;\nadd_header Content-Security-Policy-Report-Only "default-src \'self\'" always;',
    findings_fixed: 1,
    policy_is_report_only: true,
    needs_manual_work: 1,
  });
  assert.match(text, /Settings for nginx, which fix 1 of the findings:/);
  assert.match(text, /report-only mode/);
  assert.match(text, /1 finding needs a change that a settings file cannot make\./);
  assert.deepEqual(validate(tool.outputSchema, data), []);

  const pages = await tool.run({ url: "example.test", fix_for: "pages" }, { signal: signal() });
  assert.match(pages.data.fix.settings, /^\/\*\n  Strict-Transport-Security: /);

  const none = await tool.run({ url: "example.test" }, { signal: signal() });
  assert.equal(none.data.fix, undefined, "no settings unless asked");

  const clean = await tools({ scan: async (url) => ({ url, status: 200, grade: "A", points: 100, findings: [] }) }).scan_website.run({ url: "example.test", fix_for: "apache" }, { signal: signal() });
  assert.equal(clean.data.fix.settings, "");
  assert.match(clean.text, /No header settings need adding for Apache/);

  assert.deepEqual(validate(tool.inputSchema, { url: "example.test", fix_for: "vercel" }), []);
  assert.notDeepEqual(validate(tool.inputSchema, { url: "example.test", fix_for: "iis" }), [], "an unknown host is rejected before the tool runs");
});

test("scan_website refuses internal targets, odd schemes and credentials", async () => {
  const { scan_website: tool } = tools();
  const refused = (url, pattern) => assert.rejects(tool.run({ url }, { signal: signal() }), (e) => e instanceof ToolError && pattern.test(e.message), url);
  await refused("http://127.0.0.1:8080/", /private or local network/);
  await refused("intranet.test", /private or local network/);
  await refused("http://169.254.169.254/latest/meta-data/", /private or local network/);
  await refused("http://[::1]/", /private or local network/);
  await refused("bounce.test", /private or local network/); // a public site that redirects inside
  await refused("file:///etc/passwd", /Only http and https/);
  await refused("https://user:pw@example.test/", /user name or password/);
  await refused("http://exa mple.test", /not a valid website address/);
  await refused("nowhere.test", /Could not find/);
  await refused("example.test/down", /Could not reach example\.test: ECONNREFUSED/);
});

test("scan_website can be allowed to reach internal addresses by whoever runs the server", async () => {
  const { scan_website: tool } = tools({ env: { SITECHECK_ALLOW_INTERNAL: "1" } });
  const { data } = await tool.run({ url: "http://intranet.test/" }, { signal: signal() });
  assert.equal(data.grade, "B");
});

test("scan_website stops at the time limit and on cancel", async () => {
  const never = () => new Promise(() => {});
  const { scan_website: slow } = tools({ scan: never, timeoutMs: 30 });
  await assert.rejects(slow.run({ url: "example.test" }, { signal: signal() }), /took longer than 0\.03 seconds/);

  const controller = new AbortController();
  const { scan_website: tool } = tools({ scan: never });
  const run = tool.run({ url: "example.test" }, { signal: controller.signal });
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(run, /cancelled/);
});

test("check_build_folder reports on a real folder", async () => {
  const { check_build_folder: tool } = tools();
  const { text, data } = await tool.run({ folder: "dist" }, { signal: signal() });
  assert.equal(data.verdict, "Not ready");
  assert.ok(data.findings.some((f) => f.id === "broken-link"));
  assert.match(text, /^Not ready\. Grade [A-F] \(\d+\/100\), 1 page and 1 files in dist/);
  assert.match(text, /Where: index\.html → \/missing\.html/);
  assert.deepEqual(validate(tool.outputSchema, data), []);

  const ignored = await tool.run({ folder: "dist", ignore: ["broken-link"] }, { signal: signal() });
  assert.ok(!ignored.data.findings.some((f) => f.id === "broken-link"));
});

test("check_build_folder stays inside the allowed folders", async () => {
  const cwd = project();
  const other = project();
  const [, tool] = createTools({ env: {}, cwd });
  const refused = (folder, pattern) => assert.rejects(tool.run({ folder }, { signal: signal() }), (e) => e instanceof ToolError && pattern.test(e.message), folder);
  await refused("..", /outside the folders/);
  await refused("/etc", /outside the folders/);
  await refused(join(other, "dist"), /outside the folders/);
  await refused("nope", /does not exist/);
  await refused("empty", /No HTML files found in "empty"/);

  const [, wider] = createTools({ env: { SITECHECK_ROOTS: [cwd, other].join(process.platform === "win32" ? ";" : ":") }, cwd });
  assert.equal((await wider.run({ folder: join(other, "dist") }, { signal: signal() })).data.pages, 1);
});

test("tool definitions are complete", () => {
  for (const tool of createTools({ env: {}, cwd: project() })) {
    assert.match(tool.name, /^[a-z_]+$/);
    assert.ok(tool.description.length > 80, "descriptions tell the model when to use the tool");
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(tool.annotations.readOnlyHint, true);
  }
});
