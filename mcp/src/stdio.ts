import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server.js";

/**
 * stdio transport for local MCP clients (Claude Desktop, Claude Code, Cursor).
 * Never write to stdout: it carries the protocol. Logs go to stderr.
 */
const server = createServer();
await server.connect(new StdioServerTransport());
console.error("[hookwatch-mcp] stdio transport ready");
