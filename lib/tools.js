/** The tools this server offers. Each returns text for the assistant plus the same result as data. */
import { delimiter } from "node:path";
import { scan as scanWebsite } from "siterisk";
import { scan as checkFolder, scanWithExternal as checkFolderAndLinks } from "shipcheck";
import { ToolError } from "./protocol.js";
import { assertPublicHost, resolveAllowedFolder, Refused } from "./guard.js";

const SEVERITIES = ["high", "medium", "low", "info"];
const findingSchema = {
  type: "object",
  properties: { id: { type: "string" }, severity: { type: "string", enum: SEVERITIES }, title: { type: "string" }, fix: { type: "string" } },
  required: ["id", "severity", "title", "fix"],
};
const gradeSchema = { grade: { type: "string", enum: ["A", "B", "C", "D", "F"] }, points: { type: "integer", minimum: 0, maximum: 100 } };

const lines = (findings, describe) => (findings.length ? findings.map((f) => `- [${f.severity.toUpperCase()}] ${f.title}${describe(f)}\n  Fix: ${f.fix}`).join("\n") : "No problems found.");
const refuse = (error) => {
  if (error instanceof Refused) throw new ToolError(error.message);
  throw error;
};

/** Run `work`, but give up when the client cancels or the time limit passes. */
async function limited(work, signal, ms, what) {
  let timer;
  const stop = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new ToolError(`${what} took longer than ${ms / 1000} seconds and was stopped.`)), ms);
    signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
  });
  try {
    return await Promise.race([work, stop]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {object} [options] everything is injectable so the tools can be tested without a network
 */
export function createTools({ env = process.env, cwd = process.cwd(), scan = scanWebsite, check = checkFolder, checkWithLinks = checkFolderAndLinks, lookup, timeoutMs = 60_000 } = {}) {
  const allowInternal = env.SITECHECK_ALLOW_INTERNAL === "1";
  const roots = (env.SITECHECK_ROOTS || "").split(delimiter).map((r) => r.trim()).filter(Boolean);
  if (!roots.length) roots.push(cwd);

  return [
    {
      name: "scan_website",
      title: "Scan a live website for security risks",
      description:
        "Visit a public website once, like a browser would, and grade its security setup from A to F: HTTPS and certificate, security headers, cookie flags, and risky page content. Returns each problem with the exact fix. Read-only: it never logs in, submits forms or probes for hidden files. Use it when asked whether a live site is secure or how to harden it.",
      inputSchema: {
        type: "object",
        properties: { url: { type: "string", minLength: 3, maxLength: 2048, description: "The website address, such as example.com or https://staging.example.com" } },
        required: ["url"],
        additionalProperties: false,
      },
      outputSchema: {
        type: "object",
        properties: { url: { type: "string" }, status: { type: "integer" }, ...gradeSchema, findings: { type: "array", items: findingSchema } },
        required: ["url", "grade", "points", "findings"],
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      async run({ url }, { signal }) {
        let target;
        try {
          target = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`);
        } catch {
          throw new ToolError(`"${url}" is not a valid website address.`);
        }
        if (target.protocol !== "http:" && target.protocol !== "https:") throw new ToolError("Only http and https addresses can be scanned.");
        if (target.username || target.password) throw new ToolError("Addresses that contain a user name or password are not scanned.");
        await assertPublicHost(target.hostname, { lookup, allowInternal }).catch(refuse);

        let result;
        try {
          result = await limited(scan(target.href), signal, timeoutMs, "The scan");
        } catch (error) {
          if (error instanceof ToolError || signal.aborted) throw error;
          throw new ToolError(`Could not reach ${target.host}: ${error?.cause?.code || error?.message || "unknown error"}.`);
        }
        // The site may have redirected somewhere else. Do not hand back details of an internal address.
        await assertPublicHost(new URL(result.url).hostname, { lookup, allowInternal }).catch(refuse);

        const data = { url: result.url, status: result.status, grade: result.grade, points: result.points, findings: result.findings.map(({ id, severity, title, detail, fix }) => ({ id, severity, title, ...(detail ? { detail } : {}), fix })) };
        const text = `Security grade ${data.grade} (${data.points}/100) for ${data.url}\n\n${lines(data.findings, (f) => (f.detail ? `\n  Why it matters: ${f.detail}` : ""))}`;
        return { text, data };
      },
    },
    {
      name: "check_build_folder",
      title: "Check a built website before launch",
      description:
        "Read a website's build output folder (such as dist, public or _site) and report what would embarrass you on launch day: broken links, secret keys and private files about to be published, missing search and accessibility basics, placeholder text and oversized files. Returns a verdict (Ready to ship, Ready after small fixes, Not ready), a grade and the fix for each problem. Read-only and offline unless check_outside_links is true. Use it before deploying a site.",
      inputSchema: {
        type: "object",
        properties: {
          folder: { type: "string", minLength: 1, maxLength: 4096, description: "Path to the build output folder, relative to the project or absolute." },
          base: { type: "string", maxLength: 200, description: "The path the site is served from when that is not the domain root, such as /my-repo/ for a GitHub Pages project site." },
          check_outside_links: { type: "boolean", description: "Also visit links to other websites to find dead ones. Uses the network and takes longer." },
          ignore: { type: "array", maxItems: 50, items: { type: "string", pattern: "^[a-z0-9-]{1,40}$" }, description: "Check ids to skip, such as no-sitemap." },
        },
        required: ["folder"],
        additionalProperties: false,
      },
      outputSchema: {
        type: "object",
        properties: {
          verdict: { type: "string" },
          ...gradeSchema,
          pages: { type: "integer" },
          files: { type: "integer" },
          findings: { type: "array", items: { ...findingSchema, properties: { ...findingSchema.properties, where: { type: "string" } } } },
        },
        required: ["verdict", "grade", "points", "pages", "files", "findings"],
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async run({ folder, base, check_outside_links: outside = false, ignore = [] }, { signal }) {
        let real;
        try {
          real = resolveAllowedFolder(folder, roots, cwd);
        } catch (error) {
          refuse(error);
        }
        let result;
        try {
          result = outside ? await limited(checkWithLinks(real, { base, ignore }), signal, timeoutMs * 3, "The link check") : check(real, { base, ignore });
        } catch (error) {
          if (error instanceof ToolError || signal.aborted) throw error;
          throw new ToolError(String(error?.message || error).replaceAll(real, folder));
        }
        const data = { verdict: result.verdict, grade: result.grade, points: result.points, pages: result.pages, files: result.files, findings: result.findings };
        const text = `${data.verdict}. Grade ${data.grade} (${data.points}/100), ${data.pages} page${data.pages === 1 ? "" : "s"} and ${data.files} files in ${folder}\n\n${lines(data.findings, (f) => `\n  Where: ${f.where}`)}`;
        return { text, data };
      },
    },
  ];
}
