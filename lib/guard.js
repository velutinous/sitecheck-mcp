/**
 * Safety limits. An AI assistant chooses the arguments for these tools, and it
 * may be acting on text it read somewhere untrusted. So the server itself
 * decides what may be scanned and which folders may be read.
 */
import { BlockList, isIP } from "node:net";
import { lookup as dnsLookup } from "node:dns/promises";
import { realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";

const internal = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, including cloud metadata services
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // protocol assignments
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, including broadcast
]) internal.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::", 127], // unspecified and loopback
  ["64:ff9b::", 96], // NAT64
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["ff00::", 8], // multicast
]) internal.addSubnet(network, prefix, "ipv6");

/** True for loopback, private, link-local and other addresses that are not on the public internet. */
export function isInternalAddress(address) {
  const family = isIP(address);
  if (family === 4) return internal.check(address, "ipv4");
  if (family !== 6) return true; // not an address at all: refuse
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return internal.check(mapped[1], "ipv4");
  // BlockList also matches IPv4 rules against IPv4-mapped IPv6 written in hex, such as ::ffff:7f00:1.
  return internal.check(address, "ipv6");
}

export class Refused extends Error {}

/**
 * Throws Refused unless every address the host name resolves to is public.
 * Checking every address stops a name that answers with one public and one private address.
 */
export async function assertPublicHost(hostname, { lookup = dnsLookup, allowInternal = false } = {}) {
  if (allowInternal) return;
  const host = hostname.replace(/^\[|\]$/g, "");
  let addresses;
  if (isIP(host)) addresses = [host];
  else {
    try {
      addresses = (await lookup(host, { all: true })).map((a) => a.address);
    } catch {
      throw new Refused(`Could not find ${host}. Check the address.`);
    }
  }
  if (!addresses.length || addresses.some(isInternalAddress)) {
    throw new Refused(`${host} is on a private or local network, so it will not be scanned. Whoever runs this server can allow it by setting SITECHECK_ALLOW_INTERNAL=1.`);
  }
}

/**
 * Resolve a folder the assistant asked for, and throw Refused unless it is inside
 * one of the allowed roots. Symbolic links are followed first, so a link cannot lead outside.
 */
export function resolveAllowedFolder(requested, roots, cwd = process.cwd()) {
  const wanted = resolve(cwd, requested);
  let real;
  try {
    real = realpathSync(wanted);
  } catch {
    throw new Refused(`The folder ${requested} does not exist.`);
  }
  if (!statSync(real).isDirectory()) throw new Refused(`${requested} is a file, not a folder.`);
  const allowed = roots.some((root) => {
    let realRoot;
    try {
      realRoot = realpathSync(resolve(cwd, root));
    } catch {
      return false;
    }
    return real === realRoot || real.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep);
  });
  if (!allowed) throw new Refused(`${requested} is outside the folders this server may read (${roots.join(", ")}). Whoever runs this server can change that with SITECHECK_ROOTS.`);
  return real;
}
