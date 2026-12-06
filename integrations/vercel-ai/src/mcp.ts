/**
 * Minimal Streamable HTTP client for the hosted Hook Radar MCP server.
 *
 * The server is stateless and answers one POST in a single JSON response (or an
 * SSE frame), so a tool call needs no initialize handshake, no session id and
 * no long-lived stream. Plain fetch keeps the integration dependency-free.
 */

/** The hosted Hook Radar MCP endpoint (Streamable HTTP). */
export const DEFAULT_MCP_URL = "https://hookradar-mcp.onrender.com/mcp";

const DEFAULT_TIMEOUT_MS = 90_000;

export type McpRemoteOptions = {
  /** MCP endpoint. Defaults to $HOOKWATCH_MCP_URL, then the hosted server. */
  url?: string;
  /** Fetch implementation. Tests pass a mock; production uses the global. */
  fetch?: typeof fetch;
  /** Per-call timeout. Defaults to 90s: find_route simulates several pools. */
  timeoutMs?: number;
};

export type McpToolResult = {
  /** The server's plain-text answer, one fact per line. */
  text: string;
  /** The server's structured content: the same data as its JSON block. */
  json: Record<string, unknown>;
};

export class McpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpError";
  }
}

/** Resolve the endpoint: explicit option, then $HOOKWATCH_MCP_URL, then hosted. */
export function mcpEndpoint(url?: string): string {
  const explicit = url?.trim() || process.env.HOOKWATCH_MCP_URL?.trim();
  return explicit && explicit !== "" ? explicit : DEFAULT_MCP_URL;
}

type Envelope = {
  result?: {
    content?: Array<{ type?: string; text?: string }>;
    structuredContent?: unknown;
    isError?: boolean;
  };
  error?: { code?: number; message?: string };
};

let nextId = 1;

/**
 * Call one Hook Radar MCP tool by name.
 *
 * Throws `McpError` with a one-line reason when the server is unreachable, the
 * call fails, or the tool reports an error, so an agent can say what went wrong.
 */
export async function callMcpTool(
  name: string,
  args: Record<string, unknown>,
  opts: McpRemoteOptions = {},
): Promise<McpToolResult> {
  const url = mcpEndpoint(opts.url);
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: nextId++,
    method: "tools/call",
    params: { name, arguments: args },
  });

  let response: Response;
  try {
    response = await doFetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new McpError(`Hook Radar MCP is unreachable at ${url} (${firstLine(error)}).`);
  }

  const raw = await response.text().catch(() => "");
  if (!response.ok) {
    const detail = raw ? `: ${firstLine(raw)}` : "";
    throw new McpError(`Hook Radar MCP returned HTTP ${response.status}${detail}.`);
  }

  const envelope = parseEnvelope(raw, response.headers.get("content-type") ?? "");
  if (envelope.error) {
    throw new McpError(`Hook Radar MCP error: ${envelope.error.message ?? "unknown error"}.`);
  }
  const result = envelope.result;
  if (!result) throw new McpError("Hook Radar MCP returned no result.");

  const blocks = (result.content ?? []).filter((block) => block?.type === "text");
  // The server sends the human answer first and the same data as a ```json block
  // second; keep the fence out of `text` so an agent can quote it as-is.
  const human = blocks.filter((block) => !(block.text ?? "").trimStart().startsWith("```"));
  const text = (human.length > 0 ? human : blocks)
    .map((block) => block.text ?? "")
    .join("\n")
    .trim();
  if (result.isError) {
    throw new McpError(text || `Hook Radar MCP failed the ${name} call.`);
  }

  return { text, json: structured(result.structuredContent) ?? fenced(blocks) ?? { text } };
}

function parseEnvelope(raw: string, contentType: string): Envelope {
  if (contentType.includes("text/event-stream")) {
    for (const line of raw.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload === "" || payload === "[DONE]") continue;
      try {
        return JSON.parse(payload) as Envelope;
      } catch {
        // Not the message frame; keep reading.
      }
    }
    throw new McpError("Hook Radar MCP sent an event stream with no JSON-RPC message.");
  }
  try {
    return JSON.parse(raw) as Envelope;
  } catch {
    throw new McpError(`Hook Radar MCP returned a non-JSON body: ${firstLine(raw)}`);
  }
}

function structured(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Older servers send only text blocks; the second block is a ```json fence. */
function fenced(blocks: Array<{ text?: string }>): Record<string, unknown> | null {
  for (const block of blocks) {
    const value = block.text ?? "";
    const start = value.indexOf("```json");
    if (start < 0) continue;
    const end = value.indexOf("```", start + 7);
    if (end < 0) continue;
    try {
      return structured(JSON.parse(value.slice(start + 7, end).trim()));
    } catch {
      return null;
    }
  }
  return null;
}

function firstLine(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n")[0] ?? message;
}
