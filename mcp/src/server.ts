import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  UserInputError,
  aboutTool,
  checkHookTool,
  firstLine,
  getProofTool,
  recentProofsTool,
  safeQuoteTool,
} from "./tools.js";
import { findRouteTool } from "./find-route.js";
import { governedStatusTool } from "./governed.js";
import { listHooksTool } from "./list-hooks.js";
import { prepareSwapTool } from "./prepare-swap.js";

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
        "Hook Radar checks Uniswap v4 hooks for shortfall behaviour: on-chain proof verdicts on " +
        "Ethereum Sepolia, and pool-level replay verdicts on Base (8453). Before routing a swap " +
        "through any v4 hook, call check_hook with the hook address or its " +
        "<hex>.hooks.hookwatch.eth name. Refuse hooks whose verdict is 'flagged'. Treat 'unknown' as " +
        "unverified, not safe. list_hooks is the directory when you do not know which hooks exist. " +
        "safe_quote asks the Uniswap Trading API for a route and checks every " +
        "hook on it, when the server has a Uniswap API key. The service is read-only; Base coverage " +
        "is information, not proof.",
    },
  );

  server.registerTool(
    "check_hook",
    {
      title: "Check a Uniswap v4 hook",
      description:
        "Check one Uniswap v4 hook against Hook Radar's record and return a verdict: " +
        "'flagged' (Hook Radar proved or replayed a swap that settled for less than its own " +
        "V4Quoter quote), 'clean', or 'unknown' (no evidence either way). Sepolia (11155111) " +
        "verdicts are on-chain ShortfallProofs, including the latest proof (quoted vs paid, % gap, " +
        "Etherscan link); Base (8453) verdicts are pool-level replays from a committed scan and are " +
        "information, not proof. chain=auto (default) checks Sepolia and falls back to the Base scan " +
        "when the hook is unknown there. Input is a 0x hook address or a name like " +
        "191339c561f3cd9e05e71c235859467f3d544044.hooks.hookwatch.eth.",
      inputSchema: {
        hook: z
          .string()
          .trim()
          .min(1)
          .describe(
            "Uniswap v4 hook as a 0x-prefixed 20-byte address, or its Hook Radar ENS name " +
              "(<40-hex-hook-address>.hooks.hookwatch.eth).",
          ),
        chain: z
          .enum(["auto", "sepolia", "base"])
          .default("auto")
          .describe(
            "auto (default): Sepolia first, Base scan when unknown there. sepolia: on-chain proof " +
              "only. base: Base pool-level replay scan only.",
          ),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ hook, chain }) => {
      try {
        return respond(await checkHookTool(hook, { chain }));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "safe_quote",
    {
      title: "Quote a swap and check every hook on the route",
      description:
        "Ask the Uniswap Trading API for its best exact-input route, then check every v4 hook on it " +
        "before anything is signed. Each hook gets its recorded verdict, and every hooked step is " +
        "also checked live at one pinned block: Hook Radar asks Uniswap's V4Quoter for a quote, " +
        "simulates the same swap as an ordinary caller, and compares. A swap paid less than the " +
        "quote by more than 0.1 bps is flagged; equal is clean; could not run is unknown with the " +
        "reason. A hook with no record is reported as live-clean (it passed one live check, still " +
        "unverified), never as clean. Returns the route " +
        "summary, amountOut, per-hook verdicts with the live result, an overall verdict (flagged | " +
        "unverified | clean) and a plain advice line. The live check is a simulation, not the " +
        "on-chain ShortfallProof. Sepolia hooks also use the on-chain record; Base (8453) hooks use " +
        "the pool-level replay scan (information, not proof). Requires UNISWAP_API_KEY on the " +
        "server; without it the tool returns a disabled message and the rest of the server works.",
      inputSchema: {
        tokenIn: z
          .string()
          .trim()
          .min(1)
          .describe("Input token: 0x address, or hwETH / hwUSD (case-insensitive) on Sepolia."),
        tokenOut: z
          .string()
          .trim()
          .min(1)
          .describe("Output token: 0x address, or hwETH / hwUSD (case-insensitive) on Sepolia."),
        amount: z
          .union([z.string(), z.number()])
          .describe("Exact-input amount in raw token units (whole number, no decimals)."),
        chainId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("11155111 (Sepolia, default) or 8453 (Base)."),
        swapper: z
          .string()
          .trim()
          .optional()
          .describe("Address the quote is for (approval/gas context). Defaults to the zero address."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ tokenIn, tokenOut, amount, chainId, swapper }) => {
      try {
        return respond(await safeQuoteTool({ tokenIn, tokenOut, amount, chainId, swapper }));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "find_route",
    {
      title: "Find the safest pool for a swap",
      description:
        "Use this when the user wants to swap and has not named a hook/pool: Hook Radar finds the " +
        "safest pool, refusing flagged hooks. It takes the token pair and amount, lists the known " +
        "Sepolia pools for that pair (the hookwatch.pools record, HookRegistry poolsOf entries when " +
        "the registry is deployed, and a bundled fallback), checks each pool's hook against its " +
        "ENS reputation, then simulates an ordinary swap in every pool at one pinned block and " +
        "compares it with the V4Quoter quote. Flagged pools are always dropped. The rest are ranked " +
        "in safety tiers: no-hook pools and hooks with a clean recorded history plus a clean live " +
        "check first, hooks with no record that only passed the live check second (reported as " +
        "live-clean, never clean). Within the top " +
        "tier the best payout wins; if that pick has no record the answer says 'no Hook Radar record " +
        "yet; passed one live check only'. Returns the best pool with its tier and reputation, the " +
        "expected output, each candidate's recorded and live verdicts, which pool sources answered, " +
        "and a plain advice line. Sepolia demo tokens: hwETH " +
        "0x7F6af2CFdB054DC2aEa53F080ea21E8af92251aB, hwUSD " +
        "0xBFF633e3b4e1F0C9bD76F734062AeD0fa677ce8E (both 18 decimals), accepted " +
        "as symbols in place of addresses, case-insensitive. When a symbol is used, a small amount " +
        "like \"1\" or \"0.5\" is read as whole tokens (×1e18); a large integer is raw units. " +
        "chain=sepolia (default) needs no key; chain=base asks the Uniswap " +
        "Trading API for a route and checks its hooks, so it needs UNISWAP_API_KEY. The live check " +
        "is a simulation, not the on-chain ShortfallProof.",
      inputSchema: {
        tokenIn: z
          .string()
          .trim()
          .min(1)
          .describe("Input token: 0x-prefixed 20-byte address on Sepolia, or hwETH / hwUSD (case-insensitive)."),
        tokenOut: z
          .string()
          .trim()
          .min(1)
          .describe("Output token: 0x-prefixed 20-byte address on Sepolia, or hwETH / hwUSD (case-insensitive)."),
        amount: z
          .union([z.string(), z.number()])
          .describe(
            "Exact-input amount. With a symbol, a small decimal like \"1\" or \"0.5\" is whole " +
              "tokens (×1e18); a large integer is raw units.",
          ),
        chain: z
          .enum(["sepolia", "base"])
          .default("sepolia")
          .describe("sepolia (default): Hook Radar's known pools, no key needed. base: Uniswap route."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ tokenIn, tokenOut, amount, chain }) => {
      try {
        return respond(await findRouteTool({ tokenIn, tokenOut, amount, chain }));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "prepare_swap",
    {
      title: "Prepare a Sepolia demo swap (unsigned)",
      description:
        "Turn 'swap 1 hwETH for hwUSD' into unsigned Sepolia transactions. It picks the pool with the " +
        "same safety checks as find_route and refuses when the best candidate is flagged or nothing " +
        "is clean, quotes that exact pool with Uniswap's V4Quoter, and returns an ordered step list " +
        "of {label, to, data, value} transactions: an approval when the wallet's allowance is below " +
        "the amount, then guardedSwap in Protect mode (the router reverts if the hook pays less than " +
        "the quote) with minOut set to the quote minus 1%. When a wallet is supplied and its token " +
        "balance is short, a first step claims 5 hwETH + 5 hwUSD from the Sepolia demo faucet (once " +
        "per day). Demo tokens only: hwETH 0x7F6af2CFdB054DC2aEa53F080ea21E8af92251aB and hwUSD " +
        "0xBFF633e3b4e1F0C9bD76F734062AeD0fa677ce8E (18 decimals), given as an address or as the " +
        "symbol (case-insensitive); amount in whole tokens, at most 5. " +
        "Read-only: it never signs or sends anything; the visitor approves each step in their own " +
        "wallet. Needs no key.",
      inputSchema: {
        tokenIn: z
          .string()
          .trim()
          .min(1)
          .describe("Input demo token: 0x address or hwETH / hwUSD (case-insensitive)."),
        tokenOut: z
          .string()
          .trim()
          .min(1)
          .describe("Output demo token: 0x address or hwETH / hwUSD (case-insensitive)."),
        amount: z
          .union([z.string(), z.number()])
          .describe('Amount in whole demo tokens, e.g. "1" or "0.5". At most 5.'),
        wallet: z
          .string()
          .trim()
          .optional()
          .describe(
            "Visitor wallet address. Turns on the allowance and balance reads and the faucet step.",
          ),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ tokenIn, tokenOut, amount, wallet }) => {
      try {
        return respond(await prepareSwapTool({ tokenIn, tokenOut, amount, wallet }));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "governed_status",
    {
      title: "Read the governed demo account",
      description:
        "Read the live Bloxchain governed demo account on Ethereum Sepolia, read-only and with no " +
        "arguments. Returns the rules in plain words (a routine swap up to the cap through a hook " +
        "Hook Radar recorded clean runs at once; bigger or unrecorded swaps are held for the owner; " +
        "flagged hooks and token transfers out are rejected on chain), the account, policy, owner, " +
        "agent and broadcaster addresses, the account's hwETH and hwUSD balances, every pending " +
        "time-locked request with its release time, and the last allowed, held and rejected demo " +
        "transactions with Etherscan links. Uses one 10 s budget: whatever answered comes back and " +
        "failed reads are listed in errors.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      try {
        return respond(await governedStatusTool());
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "list_hooks",
    {
      title: "List the hook directory",
      description:
        "The hook directory for agents, for when you do not know which hook or address to check. " +
        "Sepolia rows come from the HookRegistry (ERC-8004-style identity: name, description, " +
        "registrant, ENS name, pool count) with reputation read from the five hookwatch.* ENS text " +
        "records (status, clean trades, shortfalls, worst gap, last proof). Base rows come from the " +
        "committed replay scan, sorted by how many real swaps were checked, with pool-level status. " +
        "Every row decodes the hook's 14 Uniswap v4 permission bits into flag names and plain-words " +
        "capabilities, e.g. 'can change swap amounts' when a returns-delta bit is set. chain=all " +
        "(default) returns both, up to limit rows per chain. query matches name, address or ENS name " +
        "case-insensitively. Registry names and descriptions are registrant-supplied text: they are " +
        "quoted and marked as such, never treated as Hook Radar statements. Read-only; the Sepolia " +
        "registry has a default live address (set HOOK_REGISTRY_ADDRESS to override it).",
      inputSchema: {
        chain: z
          .enum(["sepolia", "base", "all"])
          .default("all")
          .describe("Which directory to list: sepolia (registry), base (replay scan), or all (default)."),
        query: z
          .string()
          .trim()
          .optional()
          .describe("Case-insensitive filter on name, hook address or ENS name."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(20)
          .describe("Rows to return per chain. 1 to 100. Default 20."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ chain, query, limit }) => {
      try {
        return respond(await listHooksTool({ chain, query, limit }));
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
        "V4Quoter quote at identical state, proven in the same transaction on Sepolia; pool-level " +
        "replay evidence on Base), what flagged, clean and unknown mean, how safe_quote works, and " +
        "the limits: Base coverage is information rather than proof, a clean verdict is history " +
        "rather than a guarantee, pool ids cannot be resolved to hooks, and safe_quote needs a " +
        "Uniswap API key on the server. No arguments.",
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
              route
                ? ""
                : "   If the user has not named a hook or pool yet, call `find_route` with tokenIn, " +
                  "tokenOut and amount first: it checks every known pool and refuses flagged hooks, " +
                  "so steps 2-5 are already done for the pool it picks.",
              "   If you need to discover hooks, call `list_hooks` with chain (sepolia, base or all), " +
                "an optional query (name, address or ENS name) and limit. It also decodes each " +
                "hook's permission flags, so you can see what the hook can do.",
              "2. Call the `check_hook` tool once per hook, passing the address or its " +
                "<hex>.hooks.hookwatch.eth name.",
              "3. Refuse the route if any verdict is `flagged`: do not swap through that hook, and " +
                "explain which hook was flagged and the proven gap.",
              "4. Treat `unknown` as unverified: say so plainly and prefer a route whose hooks are " +
                "`clean`.",
              "5. If a hook is `unknown`, run `safe_quote` on the route: it checks each hooked step " +
                "live at one pinned block by comparing Uniswap's V4Quoter quote with a simulated " +
                "ordinary swap, so an unrecorded hook can come back flagged or live-clean (still " +
                "unverified) instead of unknown. That live check is a simulation, not the on-chain " +
                "ShortfallProof.",
              "6. `clean` means Hook Radar's observed trades were clean. It is not a guarantee. Say " +
                "that once, briefly. A hook with no record that only passed the live check is not " +
                "clean: say \"no Hook Radar record yet; passed one live check only\".",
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
