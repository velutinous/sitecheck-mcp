#!/usr/bin/env node
import { sitecheck } from "../lib/server.js";
import { serve } from "../lib/stdio.js";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.error(`sitecheck-mcp: an MCP server for website checks.

It talks to an AI assistant over standard input and output, so you do not run it by hand.
Add it to Claude Code with:

  claude mcp add sitecheck -- npx -y github:velutinous/sitecheck-mcp

Settings (environment variables)
  SITECHECK_ROOTS            Folders check_build_folder may read, separated by ":" (";" on Windows).
                             Default: the folder the server was started in.
  SITECHECK_ALLOW_INTERNAL   Set to 1 to let scan_website reach private and local addresses.
`);
  process.exit(0);
}

// Standard output carries protocol messages only. Anything else goes to standard error.
console.log = console.error;
await serve(sitecheck(), { input: process.stdin, output: process.stdout });
