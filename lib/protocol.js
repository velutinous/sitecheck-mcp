/**
 * A Model Context Protocol server engine, written from the specification with
 * no SDK. It is transport-free: give `handle` one parsed JSON-RPC message and
 * it resolves to the reply to send, or null when there is nothing to send.
 *
 * It speaks both eras of the protocol:
 *   modern  (2026-07-28)  stateless. Every request carries its protocol version
 *                         and client capabilities in `_meta`. No handshake.
 *   legacy  (2025-11-25 and earlier)  the client opens with `initialize`.
 */
import { validate } from "./schema.js";

export const MODERN_VERSIONS = ["2026-07-28"];
export const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
export const SUPPORTED_VERSIONS = [...MODERN_VERSIONS, ...LEGACY_VERSIONS];

export const ERROR = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  unsupportedVersion: -32022,
};

const META = "io.modelcontextprotocol/";
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/** A tool handler can throw this to tell the model what to fix. */
export class ToolError extends Error {}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const validId = (id) => typeof id === "string" || (typeof id === "number" && Number.isFinite(id));

/**
 * @param {object} options
 * @param {{name:string, version:string, title?:string}} options.info
 * @param {string} [options.instructions]
 * @param {Array<{name:string, title?:string, description:string, inputSchema:object, outputSchema?:object, annotations?:object, run:(args:object, context:{signal:AbortSignal})=>Promise<{text:string, data?:unknown}>}>} options.tools
 */
export function createServer({ info, instructions, tools }) {
  const byName = new Map();
  for (const tool of tools) {
    if (!TOOL_NAME.test(tool.name)) throw new Error(`Invalid tool name: ${tool.name}`);
    if (byName.has(tool.name)) throw new Error(`Duplicate tool name: ${tool.name}`);
    byName.set(tool.name, tool);
  }
  const listed = tools.map(({ run, ...definition }) => definition); // fixed order, so clients can cache it
  const capabilities = { tools: {} };
  const serverMeta = { [`${META}serverInfo`]: info };

  /** Legacy state: the version agreed in `initialize`. Modern requests never read it. */
  let legacyVersion = null;
  /** Requests still running, so a cancel notice can stop them. Map<id, AbortController> */
  const running = new Map();

  const reply = (id, result) => ({ jsonrpc: "2.0", id, result });
  const failure = (id, error) => ({ jsonrpc: "2.0", ...(id === undefined ? {} : { id }), error: { code: error.code, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) } });

  /** Decide which era a request belongs to, from the request alone wherever possible. */
  function eraOf(message) {
    const meta = isObject(message.params) && isObject(message.params._meta) ? message.params._meta : {};
    const version = meta[`${META}protocolVersion`];
    if (version !== undefined) {
      if (!MODERN_VERSIONS.includes(version)) throw new RpcError(ERROR.unsupportedVersion, "Unsupported protocol version", { supported: SUPPORTED_VERSIONS, requested: version });
      if (!isObject(meta[`${META}clientCapabilities`])) throw new RpcError(ERROR.invalidParams, `Missing required _meta field: ${META}clientCapabilities`);
      return "modern";
    }
    if (message.method === "initialize") return "legacy";
    if (legacyVersion) return "legacy";
    throw new RpcError(ERROR.invalidParams, `Missing required _meta field: ${META}protocolVersion. This server supports ${SUPPORTED_VERSIONS.join(", ")}.`);
  }

  const methods = {
    "server/discover": (era) => {
      if (era !== "modern") throw new RpcError(ERROR.methodNotFound, "Method not found: server/discover");
      return { supportedVersions: SUPPORTED_VERSIONS, capabilities, ...(instructions ? { instructions } : {}), ttlMs: 3_600_000, cacheScope: "public" };
    },

    initialize: (era, params) => {
      if (era !== "legacy") throw new RpcError(ERROR.methodNotFound, "initialize is not part of this protocol version. Send requests directly.");
      const requested = params.protocolVersion;
      if (typeof requested !== "string") throw new RpcError(ERROR.invalidParams, "initialize needs a protocolVersion");
      // The handshake rule: agree to the client's version if we speak it, otherwise offer our newest handshake version.
      legacyVersion = LEGACY_VERSIONS.includes(requested) ? requested : LEGACY_VERSIONS[0];
      return { protocolVersion: legacyVersion, capabilities, serverInfo: info, ...(instructions ? { instructions } : {}) };
    },

    ping: () => ({}),

    "tools/list": (era) => (era === "modern" ? { tools: listed, ttlMs: 3_600_000, cacheScope: "public" } : { tools: listed }),

    "tools/call": async (era, params, signal) => {
      if (typeof params.name !== "string") throw new RpcError(ERROR.invalidParams, "tools/call needs a tool name");
      const tool = byName.get(params.name);
      if (!tool) throw new RpcError(ERROR.invalidParams, `Unknown tool: ${params.name}`);
      const args = params.arguments ?? {};
      if (!isObject(args)) throw new RpcError(ERROR.invalidParams, "Tool arguments must be an object");

      // Bad arguments and failed runs are reported inside the result, where the model can read them and try again.
      const problems = validate(tool.inputSchema, args);
      if (problems.length) return toolFailure(`Invalid input: ${problems.join("; ")}.`);
      try {
        const { text, data } = await tool.run(args, { signal });
        return { content: [{ type: "text", text }], ...(data === undefined ? {} : { structuredContent: data }), isError: false };
      } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof ToolError) return toolFailure(error.message);
        process.emitWarning?.(`Tool ${tool.name} failed: ${error?.stack || error}`);
        return toolFailure("The tool failed unexpectedly. See the server log for details.");
      }
    },
  };
  const toolFailure = (text) => ({ content: [{ type: "text", text }], isError: true });

  function notify(message) {
    if (message.method === "notifications/cancelled") {
      const id = message.params?.requestId;
      running.get(id)?.abort();
      running.delete(id);
    }
    // Every other notification, such as notifications/initialized, needs no action.
    return null;
  }

  /** @returns {Promise<object|null>} the JSON-RPC reply, or null */
  async function handle(message) {
    if (!isObject(message) || message.jsonrpc !== "2.0") return failure(isObject(message) && validId(message.id) ? message.id : undefined, new RpcError(ERROR.invalidRequest, "Not a JSON-RPC 2.0 message"));
    if (typeof message.method !== "string") {
      // A reply or something malformed. Clients must not send replies, so there is nothing to answer.
      return "id" in message && !("result" in message) && !("error" in message) ? failure(validId(message.id) ? message.id : undefined, new RpcError(ERROR.invalidRequest, "Missing method")) : null;
    }
    if (!("id" in message)) return notify(message);
    const { id } = message;
    if (!validId(id)) return failure(undefined, new RpcError(ERROR.invalidRequest, "Request id must be a string or a number"));
    if (message.params !== undefined && !isObject(message.params)) return failure(id, new RpcError(ERROR.invalidParams, "params must be an object"));

    const controller = new AbortController();
    try {
      const era = eraOf(message);
      const method = methods[message.method];
      if (!method) throw new RpcError(ERROR.methodNotFound, `Method not found: ${message.method}`);
      if (running.has(id)) throw new RpcError(ERROR.invalidRequest, `Request id ${JSON.stringify(id)} is already in use`);
      running.set(id, controller);
      const result = await method(era, message.params ?? {}, controller.signal);
      if (controller.signal.aborted) return null; // cancelled: the client is no longer listening for this id
      return reply(id, era === "modern" ? { resultType: "complete", ...result, _meta: serverMeta } : result);
    } catch (error) {
      if (controller.signal.aborted) return null;
      if (error instanceof RpcError) return failure(id, error);
      process.emitWarning?.(`Request ${message.method} failed: ${error?.stack || error}`);
      return failure(id, new RpcError(ERROR.internal, "Internal error"));
    } finally {
      if (running.get(id) === controller) running.delete(id);
    }
  }

  return { handle, parseError: () => failure(undefined, new RpcError(ERROR.parse, "Parse error: each line must be one JSON message")), running: () => running.size };
}
