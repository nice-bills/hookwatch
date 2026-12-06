import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { askAgent, type AskDeps } from "./agent.js";
import { createServer } from "./server.js";

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers": "content-type, accept, authorization, mcp-session-id, mcp-protocol-version, last-event-id",
  "access-control-expose-headers": "mcp-session-id, mcp-protocol-version",
  "access-control-max-age": "86400",
};

const ASK_ORIGIN = "https://hookradar.onrender.com";
const LOCALHOST_ORIGIN = /^http:\/\/localhost(:\d+)?$/;

/** `POST /ask` CORS: the deployed site and any localhost port, nothing else. */
export function askCorsHeaders(origin: string | null): Record<string, string> {
  const allowed = origin !== null && (origin === ASK_ORIGIN || LOCALHOST_ORIGIN.test(origin));
  const headers: Record<string, string> = {
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
    vary: "origin",
  };
  if (allowed) headers["access-control-allow-origin"] = origin;
  return headers;
}

function askResponse(data: unknown, status: number, origin: string | null): Response {
  const headers = new Headers(askCorsHeaders(origin));
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(data), { status, headers });
}

/**
 * Visitor IP for the best-effort per-visitor cap.
 *
 * `x-forwarded-for` is caller-controlled on its left: only the rightmost entry is
 * added by the proxy in front of us, so that is the one we can use. Cloudflare and
 * Render's own headers are better when present; the socket address is the fallback.
 */
export function resolveClientIp(headers: Headers, socketAddress: string | null): string {
  for (const name of ["cf-connecting-ip", "true-client-ip"]) {
    const value = headers.get(name)?.trim();
    if (value) return value;
  }
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    const entries = forwarded
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part !== "");
    const last = entries.at(-1);
    if (last) return last;
  }
  return socketAddress?.trim() || "unknown";
}

function clientIp(req: Request, server: ReturnType<typeof Bun.serve>): string {
  let socketAddress: string | null = null;
  try {
    socketAddress = server.requestIP(req)?.address ?? null;
  } catch {
    socketAddress = null;
  }
  return resolveClientIp(req.headers, socketAddress);
}

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) headers.set(key, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export type StartedServer = {
  server: ReturnType<typeof Bun.serve>;
  port: number;
  url: string;
};

/** Optional dependencies, used by tests to inject the model and fresh budgets. */
export type ServerDeps = { ask?: AskDeps };

/**
 * Streamable HTTP MCP endpoint at /mcp, stateless: one server + transport per
 * request, so any number of remote connectors can share it with no session state.
 * `POST /ask` is the hosted chat agent; its model is injected in tests.
 */
export function startServer(
  port: number = Number(process.env.PORT ?? 8787),
  hostname = "0.0.0.0",
  deps: ServerDeps = {},
): StartedServer {
  const server = Bun.serve({
    port,
    hostname,
    idleTimeout: 120,
    async fetch(req) {
      const url = new URL(req.url);
      const origin = req.headers.get("origin");

      if (url.pathname === "/ask") {
        if (req.method === "OPTIONS") {
          return new Response(null, { status: 204, headers: askCorsHeaders(origin) });
        }
        if (req.method !== "POST") {
          return askResponse(
            { answer: "Method not allowed", toolCalls: [], refused: true },
            405,
            origin,
          );
        }
        let payload: unknown;
        try {
          payload = await req.json();
        } catch {
          return askResponse(
            { answer: "Send a JSON body with a message string.", toolCalls: [], refused: true },
            400,
            origin,
          );
        }
        const result = await askAgent(payload, { ...deps.ask, ip: clientIp(req, server) });
        return askResponse(result.body, result.status, origin);
      }

      if (req.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }

      if (url.pathname === "/health") {
        return withCors(
          new Response("ok", { headers: { "content-type": "text/plain; charset=utf-8" } }),
        );
      }

      if (url.pathname === "/" || url.pathname === "") {
        return withCors(
          Response.json({
            name: "Hook Radar MCP",
            endpoint: "/mcp",
            ask: "/ask",
            health: "/health",
            transport: "streamable-http (stateless)",
            tools: [
              "check_hook",
              "safe_quote",
              "find_route",
              "prepare_swap",
              "list_hooks",
              "governed_status",
              "get_proof",
              "recent_proofs",
              "about",
            ],
            prompts: ["before_swap"],
          }),
        );
      }

      if (url.pathname !== "/mcp") {
        return withCors(new Response("Not found", { status: 404 }));
      }

      if (req.method !== "POST" && req.method !== "GET" && req.method !== "DELETE") {
        return withCors(new Response("Method not allowed", { status: 405, headers: { allow: "POST, GET, DELETE" } }));
      }

      const mcp = createServer();
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });

      try {
        await mcp.connect(transport);
        const response = await transport.handleRequest(req);
        return withCors(response);
      } catch (error) {
        const detail = (error as Error)?.message ?? String(error);
        return withCors(
          Response.json({ jsonrpc: "2.0", error: { code: -32603, message: detail }, id: null }, { status: 500 }),
        );
      } finally {
        // Responses are fully materialised (JSON mode), so the per-request
        // server can close straight away. Closing twice is harmless.
        await mcp.close().catch(() => {});
      }
    },
  });

  const boundPort = server.port ?? port;
  return { server, port: boundPort, url: `http://${hostname === "0.0.0.0" ? "127.0.0.1" : hostname}:${boundPort}` };
}

if (import.meta.main) {
  const { url } = startServer();
  console.log(`Hook Radar MCP listening on ${url}`);
  console.log(`  MCP: ${url}/mcp   health: ${url}/health`);
}
