import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createServer } from "./server.js";

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers": "content-type, accept, authorization, mcp-session-id, mcp-protocol-version, last-event-id",
  "access-control-expose-headers": "mcp-session-id, mcp-protocol-version",
  "access-control-max-age": "86400",
};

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

/**
 * Streamable HTTP MCP endpoint at /mcp, stateless: one server + transport per
 * request, so any number of remote connectors can share it with no session state.
 */
export function startServer(
  port: number = Number(process.env.PORT ?? 8787),
  hostname = "0.0.0.0",
): StartedServer {
  const server = Bun.serve({
    port,
    hostname,
    idleTimeout: 120,
    async fetch(req) {
      const url = new URL(req.url);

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
            health: "/health",
            transport: "streamable-http (stateless)",
            tools: [
              "check_hook",
              "safe_quote",
              "find_route",
              "list_hooks",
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
