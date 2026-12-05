/** The tools this server offers. Each returns text for the assistant plus the same result as data. */
import { delimiter } from "node:path";
import { scan as scanWebsite, describeEmail, fixFor, HOSTS } from "siterisk";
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
        "Visit a public website once, like a browser would, and grade its security setup from A to F: HTTPS and certificate, security headers, cookie flags, risky page content, and whether email from its domain can be forged (SPF and DMARC). Returns each problem with the exact fix. Set fix_for to also get the header settings that fix the findings, ready to paste for that host. Read-only: it never logs in, submits forms or probes for hidden files. Use it when asked whether a live site is secure or how to harden it.",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", minLength: 3, maxLength: 2048, description: "The website address, such as example.com or https://staging.example.com" },
          fix_for: { type: "string", enum: Object.keys(HOSTS), description: "Where the site is hosted, to get ready-to-paste settings: pages (Cloudflare Pages or Netlify _headers file), vercel, nginx or apache." },
        },
        required: ["url"],
        additionalProperties: false,
      },
      outputSchema: {
        type: "object",
        properties: {
          url: { type: "string" },
          status: { type: "integer" },
          ...gradeSchema,
          findings: { type: "array", items: findingSchema },
          email: { type: "object", properties: { state: { type: "string", enum: ["protected", "partly", "exposed", "unknown"] }, summary: { type: "string" } }, required: ["state", "summary"] },
          fix: {
            type: "object",
            properties: { host: { type: "string" }, settings: { type: "string" }, findings_fixed: { type: "integer" }, policy_is_report_only: { type: "boolean" }, needs_manual_work: { type: "integer" } },
            required: ["host", "settings", "findings_fixed", "policy_is_report_only", "needs_manual_work"],
          },
        },
        required: ["url", "grade", "points", "findings"],
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      async run({ url, fix_for: fixHost }, { signal }) {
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
        let text = `Security grade ${data.grade} (${data.points}/100) for ${data.url}\n\n${lines(data.findings, (f) => (f.detail ? `\n  Why it matters: ${f.detail}` : ""))}`;

        // Older scanners return no email field. Say nothing then, instead of "could not be checked".
        if (result.email !== undefined) {
          const verdict = describeEmail(result.email);
          data.email = { state: verdict.state, summary: verdict.text };
          text += `\n\nEmail: ${verdict.text}`;
        }
        if (fixHost) {
          const fix = fixFor(result.findings, fixHost);
          data.fix = { host: fixHost, settings: fix.config, findings_fixed: fix.fixed, policy_is_report_only: fix.trial, needs_manual_work: fix.manual.length };
          text += fix.config
            ? `\n\nSettings for ${HOSTS[fixHost]}, which fix ${fix.fixed} of the findings:\n\n${fix.config}`
            : `\n\nNo header settings need adding for ${HOSTS[fixHost]}.`;
          if (fix.trial) text += "\n\nThe Content-Security-Policy is in report-only mode: it blocks nothing yet. Tune it against what the browser reports, then rename the header to Content-Security-Policy.";
          if (fix.manual.length) text += `\n\n${fix.manual.length} finding${fix.manual.length === 1 ? " needs" : "s need"} a change that a settings file cannot make.`;
        }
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
