import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  UserInputError,
  aboutTool,
  checkHookTool,
  firstLine,
  getProofTool,
  recentProofsTool,
} from "./tools.js";

const SERVER_VERSION = "0.1.0";

function text(value: string) {
  return { type: "text" as const, text: value };
}

/** One short human-readable block, then the structured JSON as a second block. */
function respond(payload: { text: string; json: unknown }) {
  return {
    content: [text(payload.text), text("```json\n" + JSON.stringify(payload.json, null, 2) + "\n```")],
    structuredContent: payload.json as Record<string, unknown>,
  };
}

function fail(error: unknown) {
  const message =
    error instanceof UserInputError
      ? error.message
      : error instanceof Error
        ? firstLine(error)
        : String(error);
  return { content: [text(`Error: ${message}`)], isError: true };
}

/**
 * The Hook Radar MCP server definition, shared by the HTTP and stdio transports.
 * Stateless and read-only: no keys, no environment secrets, no chain writes.
 */
export function createServer(): McpServer {
  const server = new McpServer(
    { name: "hook-radar", version: SERVER_VERSION, title: "Hook Radar" },
    {
      instructions:
        "Hook Radar checks Uniswap v4 hooks for shortfall behaviour on Ethereum Sepolia. " +
        "Before routing a swap through any v4 hook, call check_hook with the hook address or its " +
        "<hex>.hooks.hookwatch.eth name. Refuse hooks whose verdict is 'flagged'. Treat 'unknown' as " +
        "unverified, not safe. The service is read-only and testnet-only.",
    },
  );

  server.registerTool(
    "check_hook",
    {
      title: "Check a Uniswap v4 hook",
      description:
        "Check one Uniswap v4 hook against Hook Radar's on-chain record and return a verdict: " +
        "'flagged' (Hook Radar proved the hook settled a swap for less than its own V4Quoter quote at " +
        "the same state), 'clean' (every guarded swap observed paid at least the quote), or 'unknown' " +
        "(no evidence either way). Includes the latest shortfall proof (quoted vs paid, % gap, " +
        "Etherscan link) when flagged, and the hook's ENS name. Call this before swapping through a " +
        "hook. Input is a 0x hook address or a name like " +
        "191339c561f3cd9e05e71c235859467f3d544044.hooks.hookwatch.eth. Testnet (Sepolia) only.",
      inputSchema: {
        hook: z
          .string()
          .trim()
          .min(1)
          .describe(
            "Uniswap v4 hook as a 0x-prefixed 20-byte address, or its Hook Radar ENS name " +
              "(<40-hex-hook-address>.hooks.hookwatch.eth).",
          ),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ hook }) => {
      try {
        return respond(await checkHookTool(hook));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "get_proof",
    {
      title: "Read one shortfall proof",
      description:
        "Read one ShortfallProof by id from Hook Radar's contract on Ethereum Sepolia: the hook, " +
        "pool, trader, amount in, the V4Quoter quote it should have received, what it actually " +
        "settled, the gap in basis points, and the transaction that recorded it. Use this to audit a " +
        "flagged verdict. Use recent_proofs first if you do not know a valid id.",
      inputSchema: {
        id: z
          .number()
          .int()
          .min(0)
          .describe("Proof id, 0 or greater. Proofs are numbered from 0 as they are recorded."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ id }) => {
      try {
        return respond(await getProofTool(id));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "recent_proofs",
    {
      title: "List recent shortfall proofs",
      description:
        "List the most recent shortfall proofs Hook Radar recorded on Ethereum Sepolia, newest " +
        "first. Each entry gives the proof id, hook, how far short it settled (% and bps), the block " +
        "and an Etherscan link. Use it to see what Hook Radar has caught recently, or to find an id " +
        "for get_proof.",
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(20)
          .default(5)
          .describe("How many proofs to return, newest first. 1 to 20. Default 5."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ limit }) => {
      try {
        return respond(await recentProofsTool(limit));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "about",
    {
      title: "About Hook Radar",
      description:
        "Explain what Hook Radar is, how a verdict is computed (the hook paid less than its own " +
        "V4Quoter quote at identical state, proven in the same transaction), what flagged, clean and " +
        "unknown mean, and the limits: Ethereum Sepolia only, a clean verdict is history rather than " +
        "a guarantee, and pool ids cannot be resolved to hooks. No arguments.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        return respond(aboutTool());
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerPrompt(
    "before_swap",
    {
      title: "Check hooks before swapping",
      description:
        "Instructions for a swap agent: check every Uniswap v4 hook on the route with check_hook " +
        "before signing, and refuse flagged hooks.",
      argsSchema: {
        route: z
          .string()
          .optional()
          .describe("Optional list or description of the hooks on the route (addresses or ENS names)."),
      },
    },
    ({ route }) => ({
      description: "Run Hook Radar on every hook in a swap route before swapping.",
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              "Before you build, sign or send any Uniswap v4 swap, do this:",
              "",
              "1. List every distinct hook address on the route (the `hooks` field of each v4 pool key).",
              route ? `   Route hooks given: ${route}` : "   If a route has no hook (address zero), it needs no check.",
              "2. Call the `check_hook` tool once per hook, passing the address or its " +
                "<hex>.hooks.hookwatch.eth name.",
              "3. Refuse the route if any verdict is `flagged`: do not swap through that hook, and " +
                "explain which hook was flagged and the proven gap.",
              "4. Treat `unknown` as unverified: say so plainly and prefer a route whose hooks are " +
                "`clean`, or ask the user before proceeding through an unverified hook.",
              "5. `clean` means Hook Radar's observed trades were clean. It is not a guarantee. Say " +
                "that once, briefly.",
              "",
              "Verdicts come from on-chain proofs on Ethereum Sepolia only; do not imply mainnet coverage.",
            ].join("\n"),
          },
        },
      ],
    }),
  );

  return server;
}
