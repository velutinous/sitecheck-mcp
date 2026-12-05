<p align="center">
  <img src="https://capsule-render.vercel.app/api?type=waving&color=0:7F5AF0,100:2CB67D&height=180&section=header&text=sitecheck-mcp&fontSize=48&fontColor=ffffff&fontAlignY=38" alt="sitecheck-mcp" width="100%" />
</p>

<p align="center">
  <b>Let Claude check your website for you.</b><br>
  An MCP server that gives AI assistants two safe, read-only tools: scan a live site for security risks, and check a build before it goes live.
</p>

<p align="center">
  <a href="https://github.com/velutinous/sitecheck-mcp/actions/workflows/test.yml"><img src="https://github.com/velutinous/sitecheck-mcp/actions/workflows/test.yml/badge.svg" alt="Tests" /></a>
  <img src="https://img.shields.io/badge/MCP-2026--07--28-7F5AF0" alt="MCP 2026-07-28" />
  <img src="https://img.shields.io/badge/SDK-none-2CB67D" alt="No SDK" />
  <img src="https://img.shields.io/badge/license-MIT-7F5AF0" alt="MIT license" />
</p>

---

## What you can ask once it is installed

> "Is example.com set up securely? What should I fix first?"

> "Check the dist folder before I deploy. Is anything broken?"

> "Fix everything shipcheck flags as high, then check again."

The assistant runs the check, reads the result, and can act on it: explain the findings, write the missing headers, repair the broken links, and re-check its own work.

## Install

**Claude Code**

```bash
claude mcp add sitecheck -- npx -y github:velutinous/sitecheck-mcp
```

**Claude Desktop and other clients** (in the MCP servers section of the config file)

```json
{
  "mcpServers": {
    "sitecheck": {
      "command": "npx",
      "args": ["-y", "github:velutinous/sitecheck-mcp"]
    }
  }
}
```

Needs Node 20 or later.

## The tools

| Tool | What it does | Powered by |
|---|---|---|
| `scan_website` | Visits a public site once and grades its security setup from A to F: HTTPS and certificate, security headers, cookie flags, risky page content, and whether email from the domain can be forged. Every finding comes with the exact fix. Ask for a host (`fix_for`: Cloudflare Pages or Netlify, Vercel, nginx, Apache) and it also returns the settings that fix the header findings, ready to paste. | [siterisk](https://github.com/velutinous/siterisk) |
| `check_build_folder` | Reads a build folder and reports broken links, secret keys about to be published, missing search and accessibility basics, placeholder text and oversized files. Gives a ready or not ready verdict. | [shipcheck](https://github.com/velutinous/shipcheck) |

Both return a plain-English summary for the assistant and the same result as structured data with a declared schema.

## Built to be safe in an assistant's hands

An assistant picks the arguments for these tools, and it may be acting on something it read on a web page. So the server, not the assistant, decides what is allowed.

| Risk | What the server does |
|---|---|
| Being tricked into scanning your internal network or a cloud metadata address | `scan_website` resolves the host first and refuses loopback, private, link-local and other non-public addresses, on IPv4 and IPv6. If a public site redirects to an internal one, the result is withheld. |
| Being tricked into reading files elsewhere on your computer | `check_build_folder` only reads inside the folder the server was started in. Symbolic links are followed before the check, so a link cannot lead outside. |
| A finding's text containing instructions | Results are labelled as data from the website, and the server's instructions tell the assistant to treat them that way. |
| Secrets leaking into the conversation | When a key is found, the tool names the file and the kind of key. It never returns the key. |
| Changing anything | Nothing is written, submitted or logged in to. Both tools are marked read-only. |
| A scan that never finishes | Each call has a time limit, and a cancel from the client stops it. |
| Internal errors leaking details | Unexpected failures go to the server log. The assistant gets a short, safe message. |

You can widen the limits yourself with two environment variables. The assistant cannot.

| Variable | Effect |
|---|---|
| `SITECHECK_ROOTS` | Folders `check_build_folder` may read, separated by `:` (`;` on Windows). Default: the folder the server starts in. |
| `SITECHECK_ALLOW_INTERNAL=1` | Lets `scan_website` reach private and local addresses, for example to scan a site on your own machine. |

## How it is built

The protocol is implemented from the specification, with no SDK, in about 550 lines you can read in one sitting.

```
bin/sitecheck-mcp.js   starts the server on standard input and output
lib/protocol.js        the MCP engine: versions, requests, errors, cancellation
lib/stdio.js           the transport: one JSON message per line
lib/schema.js          a small JSON Schema validator for tool inputs
lib/guard.js           the safety limits: public hosts only, allowed folders only
lib/tools.js           the two tools
```

**It speaks both generations of MCP.** The 2026-07-28 revision made the protocol stateless: there is no handshake, and every request carries its own version and capabilities. Earlier revisions open with an `initialize` handshake. This server answers both, in the same process, and picks the right behaviour from each request:

| Client | How it opens | What happens |
|---|---|---|
| Modern (2026-07-28) | Any request, with `_meta` | Served statelessly. `server/discover` lists supported versions. |
| Older (2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05) | `initialize` | The handshake agrees a version and the older result shapes are used. |
| Unknown version | Any | A clear `UnsupportedProtocolVersion` error that lists what is supported. |

Other details worth knowing:

- Requests run side by side, so a slow scan never blocks a quick check.
- Bad input from the assistant comes back as a tool result it can read and correct. Protocol mistakes come back as JSON-RPC errors.
- Standard output carries protocol messages only. Logs go to standard error.
- Closing standard input shuts the server down after it has answered what is still running.

## What it is not

- It is not a penetration test. `scan_website` looks at what any visitor's browser can see.
- The internal-address check is made before the scan and again on the final address. It does not pin the connection to the address it checked, so do not rely on it as your only protection on a machine that sits next to sensitive internal services.
- `check_build_folder` reads built files. It does not run your site in a browser.
- It is tested against the specification with scripted client conversations for both protocol generations, and checked to connect with Claude Code. Other assistant apps differ, so please open an issue if yours behaves differently.

## Development

```bash
npm ci
node --test
```

The tests include end-to-end conversations with the real server process as both a modern and an older client.

## License

MIT
