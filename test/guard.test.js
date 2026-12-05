import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isInternalAddress, assertPublicHost, resolveAllowedFolder, Refused } from "../lib/guard.js";

test("internal addresses", () => {
  for (const a of ["127.0.0.1", "127.9.9.9", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:7f00:1", "64:ff9b::7f00:1", "not-an-ip", ""]) {
    assert.equal(isInternalAddress(a), true, a);
  }
  for (const a of ["1.1.1.1", "8.8.8.8", "93.184.216.34", "172.15.0.1", "172.32.0.1", "100.63.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) {
    assert.equal(isInternalAddress(a), false, a);
  }
});

const dns = (table) => async (host) => {
  if (!table[host]) throw new Error("ENOTFOUND");
  return table[host].map((address) => ({ address }));
};

test("hosts are refused when any of their addresses is internal", async () => {
  const lookup = dns({ "ok.test": ["93.184.216.34"], "sneaky.test": ["93.184.216.34", "127.0.0.1"], "inside.test": ["10.0.0.5"], "empty.test": [] });
  await assertPublicHost("ok.test", { lookup });
  await assertPublicHost("8.8.8.8", { lookup });
  for (const host of ["sneaky.test", "inside.test", "empty.test", "127.0.0.1", "[::1]", "169.254.169.254", "missing.test"]) {
    await assert.rejects(assertPublicHost(host, { lookup }), Refused, host);
  }
  await assertPublicHost("inside.test", { lookup, allowInternal: true });
});

test("folders must be inside an allowed root, after following links", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "sitecheck-")));
  mkdirSync(join(base, "project/dist"), { recursive: true });
  mkdirSync(join(base, "project-secrets"), { recursive: true });
  mkdirSync(join(base, "elsewhere"));
  writeFileSync(join(base, "project/file.txt"), "x");
  symlinkSync(join(base, "elsewhere"), join(base, "project/link"));
  const roots = [join(base, "project")];
  const cwd = join(base, "project");

  assert.equal(resolveAllowedFolder("dist", roots, cwd), join(base, "project/dist"));
  assert.equal(resolveAllowedFolder(".", roots, cwd), join(base, "project"));
  assert.equal(resolveAllowedFolder(join(base, "project/dist"), roots, cwd), join(base, "project/dist"));
  for (const bad of ["..", "../elsewhere", "../project-secrets", "link", "dist/../../elsewhere", "/", "missing", "file.txt"]) {
    assert.throws(() => resolveAllowedFolder(bad, roots, cwd), Refused, bad);
  }
});
