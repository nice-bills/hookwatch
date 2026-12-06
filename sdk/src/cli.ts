import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createWalletClient,
  formatUnits,
  http,
  parseUnits,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { computePoolId, erc20Abi } from "./abi.js";
import { checkHook, createRpcClient } from "./check.js";
import { guardedSwap, quoteGuardedSwap } from "./swap.js";
import { listProofs } from "./proofs.js";
import {
  listHooks,
  registerHookCalldata,
  validateRegistration,
} from "./registry.js";
import { hookEnsName } from "./ens.js";
import { SEPOLIA_DEFAULTS, defaultHookRegistry } from "./defaults.js";
import {
  ShortfallError,
  type HookCheck,
  type ListHooksOptions,
  type ListedHook,
  type PoolKey,
} from "./types.js";

/** Anvil's public test keys. The CLI signs with nothing else. */
const ANVIL_KEYS: readonly Hex[] = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
];

type PoolRecord = PoolKey & { poolId: Hex; sqrtPriceX96?: string };

type DeploymentFile = {
  chainId: number;
  hookWatch: Address;
  tokens: Record<string, Address>;
  hooks: Record<string, { address: Address; bps?: number }>;
  pools: Record<string, PoolRecord>;
};

type ConfigFile = {
  chainId: number;
  publicRpc: string;
  uniswap: { v4Quoter: Address };
  ens: { universalResolver: Address };
};

export type CliIO = {
  log: (line: string) => void;
  error: (line: string) => void;
};

const defaultIO: CliIO = {
  log: (line) => console.log(line),
  error: (line) => console.error(line),
};

/** Test seams: replace the network reads, never the formatting. */
export type CliDeps = {
  listHooks?: (opts: ListHooksOptions) => Promise<ListedHook[]>;
  createClient?: (rpcUrl: string) => ReturnType<typeof createRpcClient>;
};

type Parsed = {
  positionals: string[];
  flags: Record<string, string | boolean>;
};

export function parseArgs(args: string[]): Parsed {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const name = arg.slice(2);
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[name] = next;
      i++;
    } else {
      flags[name] = true;
    }
  }
  return { positionals, flags };
}

/** Every value given to a repeatable flag, in order (`--pool a --pool b`). */
export function collectFlagValues(args: string[], name: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== `--${name}`) continue;
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      values.push(next);
      i++;
    }
  }
  return values;
}

const flagString = (flags: Parsed["flags"], name: string): string | undefined => {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
};

const flagBool = (flags: Parsed["flags"], name: string): boolean => flags[name] === true;

/** Walk up from the cwd (then from this file) to the repo that holds both configs. */
export function findRepoRoot(startDirs: string[] = [process.cwd(), dirname(fileURLToPath(import.meta.url))]): string {
  const candidates = [process.env.HOOKWATCH_ROOT, ...startDirs].filter(Boolean) as string[];
  for (const candidate of candidates) {
    let dir = resolve(candidate);
    while (true) {
      if (
        existsSync(join(dir, "deployments", "11155111.json")) &&
        existsSync(join(dir, "config", "sepolia.json"))
      ) {
        return dir;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  throw new Error(
    "Could not find the Hook Radar repo (needs deployments/11155111.json and config/sepolia.json). Run from the repo or set HOOKWATCH_ROOT.",
  );
}

export function loadRepoFiles(root = findRepoRoot()): {
  deployment: DeploymentFile;
  config: ConfigFile;
  root: string;
} {
  const deployment = JSON.parse(
    readFileSync(join(root, "deployments", "11155111.json"), "utf8"),
  ) as DeploymentFile;
  const config = JSON.parse(readFileSync(join(root, "config", "sepolia.json"), "utf8")) as ConfigFile;
  return { deployment, config, root };
}

/** Bigints are printed as decimal strings in --json output. */
function json(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, item) => (typeof item === "bigint" ? item.toString() : item),
    2,
  );
}

function printCheck(check: HookCheck, io: CliIO): void {
  io.log(`hook          ${check.hook}`);
  io.log(`ens           ${check.ensName}`);
  io.log(`status        ${check.status}`);
  io.log(`source        ${check.source}`);
  io.log(`clean trades  ${check.cleanTrades}`);
  io.log(`shortfalls    ${check.shortfalls}`);
  io.log(`worst gap     ${check.worstGapBps} bps`);
  io.log(`last proof    ${check.lastProof === null ? "none" : `#${check.lastProof}`}`);
  if (check.status === "unknown") {
    io.log("note          Hook Radar has no record for this hook. Unknown is not clean.");
  }
}

const HOOK_COLUMNS = ["NAME", "HOOK", "ENS NAME", "STATUS", "POOLS"] as const;

/**
 * Render the `hooks` directory as a fixed-width table:
 * name, hook, ENS name, HookWatch status and pool count.
 */
export function formatHooksTable(rows: readonly ListedHook[]): string {
  const body = rows.map((row) => [
    row.name || "(unnamed)",
    row.hook,
    row.ensName,
    row.check ? row.check.status : "-",
    String(row.pools.length),
  ]);
  const widths = HOOK_COLUMNS.map((header, column) =>
    Math.max(header.length, ...body.map((cells) => cells[column].length)),
  );
  const line = (cells: readonly string[]): string =>
    cells.map((cell, column) => (column === cells.length - 1 ? cell : cell.padEnd(widths[column]))).join("  ");
  if (body.length === 0) {
    return [line(HOOK_COLUMNS), "(no hooks listed)"].join("\n");
  }
  return [line(HOOK_COLUMNS), ...body.map(line)].join("\n");
}

async function runHooks(
  flags: Parsed["flags"],
  io: CliIO,
  deps: CliDeps,
  asJson: boolean,
): Promise<number> {
  const rpcUrl =
    flagString(flags, "rpc") ??
    process.env.RPC_URL ??
    process.env.HOOKWATCH_RPC_URL ??
    SEPOLIA_DEFAULTS.rpcUrl;
  const registry = (flagString(flags, "registry") as Address | undefined) ?? defaultHookRegistry();
  const checkStatus = !flagBool(flags, "no-check");
  // The directory's status column reads the on-chain record by default (fast, one
  // call per hook). --ens also reads the ENS mirror; ENS is a cache, never the truth.
  const noEns = !flagBool(flags, "ens");
  const client = (deps.createClient ?? createRpcClient)(rpcUrl);
  const rows = await (deps.listHooks ?? listHooks)({
    rpcUrl,
    registry,
    publicClient: client,
    checkStatus,
    hookWatch: flagString(flags, "hookwatch") as Address | undefined,
    ensRpcUrl: flagString(flags, "ens-rpc"),
    namespace: flagString(flags, "namespace"),
    universalResolver: flagString(flags, "universal-resolver") as Address | undefined,
    noEns,
    warn: (message) => io.error(message),
  });
  if (asJson) io.log(json(rows));
  else io.log(formatHooksTable(rows));
  return 0;
}

async function runRegister(
  flags: Parsed["flags"],
  poolSpecs: string[],
  io: CliIO,
  asJson: boolean,
): Promise<number> {
  const hook = flagString(flags, "hook");
  const name = flagString(flags, "name");
  if (!hook) throw new Error("--hook is required: hookwatch register --hook <address> --name <name>");
  if (name === undefined) {
    throw new Error("--name is required: hookwatch register --hook <address> --name <name>");
  }
  const description = flagString(flags, "description") ?? "";
  const registry = (flagString(flags, "registry") as Address | undefined) ?? defaultHookRegistry();
  const rpcUrl =
    flagString(flags, "rpc") ??
    process.env.RPC_URL ??
    process.env.HOOKWATCH_RPC_URL ??
    SEPOLIA_DEFAULTS.rpcUrl;

  const pools = poolSpecs.map((spec) => parsePoolSpec(spec, hook));
  const { hook: normalHook, pools: normalPools } = validateRegistration({
    hook,
    name,
    description,
    pools,
    registry,
  });
  const { to, data } = registerHookCalldata({
    hook: normalHook,
    name,
    description,
    pools: normalPools,
    registry,
  });
  const poolIds = normalPools.map((pool) => computePoolId(pool));
  const cast = `cast send ${to} ${data} --rpc-url ${rpcUrl}`;

  if (asJson) {
    io.log(json({ to, data, hook: normalHook, name, description, pools: normalPools, poolIds, cast }));
    return 0;
  }

  io.log(`registry      ${to}`);
  io.log(`hook          ${normalHook}`);
  io.log(`name          ${name}`);
  io.log(`description   ${description === "" ? "(empty)" : description}`);
  io.log(`pools         ${normalPools.length}`);
  normalPools.forEach((pool, index) => {
    io.log(
      `pool ${index}        ${poolIds[index]}  ${pool.currency0}/${pool.currency1} fee=${pool.fee} tickSpacing=${pool.tickSpacing}`,
    );
  });
  io.log(`data          ${data}`);
  io.log("");
  io.log("unsigned calldata: nothing was signed or sent. The registry also requires the");
  io.log("hook to have code, the hook to be unlisted, and every pool to be initialized");
  io.log("in the v4 PoolManager; the transaction reverts otherwise.");
  io.log("");
  io.log(cast);
  return 0;
}

/** `currency0,currency1,fee,tickSpacing`; the pool hook is always `--hook`. */
export function parsePoolSpec(spec: string, hook: string): PoolKey {
  const parts = spec.split(",").map((part) => part.trim());
  if (parts.length !== 4) {
    throw new Error(
      `--pool must be currency0,currency1,fee,tickSpacing (got "${spec}")`,
    );
  }
  const [currency0, currency1, fee, tickSpacing] = parts;
  return {
    currency0: currency0 as Address,
    currency1: currency1 as Address,
    fee: Number(fee),
    tickSpacing: Number(tickSpacing),
    hooks: hook as Address,
  };
}

export async function main(argv: string[], io: CliIO = defaultIO, deps: CliDeps = {}): Promise<number> {
  const { positionals, flags } = parseArgs(argv);
  const command = positionals[0];

  if (!command) {
    io.log(usage());
    return flagBool(flags, "help") ? 0 : 1;
  }
  if (command === "help" || command === "--help" || flagBool(flags, "help")) {
    io.log(usage());
    return 0;
  }

  if (command === "name") {
    const hook = positionals[1];
    if (!hook) throw new Error("usage: hookwatch name <hook>");
    const name = hookEnsName(hook, flagString(flags, "namespace"));
    io.log(flagBool(flags, "json") ? json({ hook, name }) : name);
    return 0;
  }

  const asJson = flagBool(flags, "json");

  // These two need no repo checkout: the registry address and RPC have Sepolia
  // defaults, so `hookwatch hooks` and `hookwatch register` work from anywhere.
  if (command === "hooks") return runHooks(flags, io, deps, asJson);
  if (command === "register") {
    return runRegister(flags, collectFlagValues(argv, "pool"), io, asJson);
  }

  const { deployment, config } = loadRepoFiles();
  const rpcUrl =
    flagString(flags, "rpc") ?? process.env.RPC_URL ?? process.env.HOOKWATCH_RPC_URL ?? config.publicRpc;
  const hookWatch = (flagString(flags, "hookwatch") ?? deployment.hookWatch) as Address;
  const namespace = flagString(flags, "namespace");
  const noEns = flagBool(flags, "no-ens");
  const client = deps.createClient ? deps.createClient(rpcUrl) : createRpcClient(rpcUrl);

  switch (command) {
    case "check": {
      const hook = positionals[1];
      if (!hook) throw new Error("usage: hookwatch check <hook> [--json] [--rpc <url>] [--no-ens]");
      const result = await checkHook(hook, {
        rpcUrl,
        hookWatch,
        ensRpcUrl: flagString(flags, "ens-rpc"),
        universalResolver: config.ens.universalResolver,
        namespace,
        noEns,
      });
      if (asJson) io.log(json(result));
      else printCheck(result, io);
      return result.status === "clean" ? 0 : 2;
    }

    case "proofs": {
      const proofs = await listProofs({ rpcUrl, hookWatch });
      if (asJson) {
        io.log(json(proofs));
        return 0;
      }
      io.log(`${proofs.length} shortfall proof${proofs.length === 1 ? "" : "s"}`);
      for (const p of proofs) {
        io.log(
          `#${p.proofId}  hook ${p.hook}  gap ${p.gapBps} bps  quoted ${p.quoted}  settled ${p.settled}  block ${p.blockNumber}`,
        );
      }
      return 0;
    }

    case "swap":
      return runSwap(flags, { deployment, config, rpcUrl, hookWatch, client, asJson, noEns, namespace, io });

    default:
      throw new Error(`unknown command: ${command}\n\n${usage()}`);
  }
}

async function runSwap(
  flags: Parsed["flags"],
  ctx: {
    deployment: DeploymentFile;
    config: ConfigFile;
    rpcUrl: string;
    hookWatch: Address;
    client: ReturnType<typeof createRpcClient>;
    asJson: boolean;
    noEns: boolean;
    namespace?: string;
    io: CliIO;
  },
): Promise<number> {
  const { deployment, config, rpcUrl, hookWatch, client, asJson, io } = ctx;
  const poolName = flagString(flags, "pool");
  if (!poolName) {
    throw new Error(`--pool is required. Pools: ${Object.keys(deployment.pools).join(", ")}`);
  }
  const pool = deployment.pools[poolName];
  if (!pool) {
    throw new Error(`unknown pool "${poolName}". Pools: ${Object.keys(deployment.pools).join(", ")}`);
  }

  const zeroForOne = !flagBool(flags, "one-for-zero");
  const input = zeroForOne ? pool.currency0 : pool.currency1;
  const decimals = await readDecimals(client, input);
  const decimalsOut = await readDecimals(client, zeroForOne ? pool.currency1 : pool.currency0);
  const amountIn = parseUnits(flagString(flags, "amount") ?? "1", decimals);
  const minOut = parseUnits(flagString(flags, "min-out") ?? "0", decimalsOut);
  const mode = (flagString(flags, "mode") ?? "protect").toLowerCase();
  if (mode !== "protect" && mode !== "report") throw new Error("--mode must be protect or report");
  const dry = flagBool(flags, "dry");

  const status = await checkHook(pool.hooks, {
    rpcUrl,
    hookWatch,
    ensRpcUrl: rpcUrl,
    universalResolver: config.ens.universalResolver,
    namespace: ctx.namespace,
    noEns: ctx.noEns,
    publicClient: client,
  });

  if (!asJson) {
    io.log(`pool          ${poolName} (${pool.poolId})`);
    io.log(`hook          ${pool.hooks}`);
    io.log(`hook status   ${status.status} (source: ${status.source})`);
    io.log(`swap          ${zeroForOne ? "currency0 -> currency1" : "currency1 -> currency0"} ${formatUnits(amountIn, decimals)}`);
    io.log(`mode          ${mode}`);
  }

  if (dry) {
    const quoted = await quoteGuardedSwap({
      key: pool,
      zeroForOne,
      amountIn,
      publicClient: client,
      quoter: config.uniswap.v4Quoter,
    });
    if (asJson) {
      io.log(
        json({
          dry: true,
          pool: poolName,
          poolId: pool.poolId,
          hook: pool.hooks,
          status,
          zeroForOne,
          mode,
          amountIn,
          quoted,
        }),
      );
    } else {
      io.log(`quote         ${quoted} (raw output units)`);
      io.log("dry run: quote only, no transaction sent.");
    }
    return status.status === "flagged" && mode === "protect" ? 2 : 0;
  }

  if (status.status === "flagged" && mode === "protect") {
    io.error("refused: hook is flagged and mode is protect. Use --mode report to record a shortfall.");
    return 2;
  }

  const privateKey = (flagString(flags, "private-key") ??
    process.env.PRIVATE_KEY ??
    ANVIL_KEYS[0]) as Hex;
  if (!ANVIL_KEYS.includes(privateKey.toLowerCase() as Hex)) {
    throw new Error("Only anvil test keys are accepted by this CLI (--private-key / PRIVATE_KEY).");
  }
  const wallet = createWalletClient({
    account: privateKeyToAccount(privateKey),
    chain: sepolia,
    transport: http(rpcUrl),
  });

  try {
    const result = await guardedSwap(wallet, {
      key: pool,
      zeroForOne,
      amountIn,
      minOut,
      mode,
      hookWatch,
      publicClient: client,
    });
    if (asJson) {
      io.log(json({ dry: false, pool: poolName, poolId: pool.poolId, hook: pool.hooks, status, ...result }));
    } else {
      io.log(`quoted        ${result.quoted}`);
      io.log(`settled       ${result.settled}`);
      io.log(`clean         ${result.clean}`);
      if (result.proofId !== undefined) io.log(`proof         #${result.proofId}`);
      io.log(`tx            ${result.txHash}`);
    }
    return result.clean ? 0 : 2;
  } catch (error) {
    if (error instanceof ShortfallError) {
      io.error(
        `refused by Hook Radar: Shortfall(hook=${error.hook}, quoted=${error.quoted}, settled=${error.settled})`,
      );
      return 2;
    }
    throw error;
  }
}

async function readDecimals(client: ReturnType<typeof createRpcClient>, token: Address): Promise<number> {
  try {
    return (await client.readContract({
      address: token,
      abi: erc20Abi,
      functionName: "decimals",
    })) as number;
  } catch {
    return 18;
  }
}

function usage(): string {
  return [
    "hookwatch - check a Uniswap v4 hook and swap through Hook Radar",
    "",
    "  hookwatch check <hook> [--json] [--rpc <url>] [--no-ens]",
    "  hookwatch name <hook>",
    "  hookwatch hooks [--json] [--no-check] [--ens] [--rpc <url>] [--registry <address>]",
    "  hookwatch register --hook <address> --name <name> [--description <text>]",
    "                    [--pool currency0,currency1,fee,tickSpacing]... [--json]",
    "  hookwatch proofs [--json] [--rpc <url>]",
    "  hookwatch swap --pool <name> [--amount <x>] [--mode protect|report] [--dry] [--json]",
    "",
    "Flags: --rpc <url>  --hookwatch <address>  --registry <address>  --ens-rpc <url>",
    "       --namespace <name>  --private-key <anvil key>  --min-out <x>  --one-for-zero",
    "",
    "`register` prints unsigned calldata and a cast send example; it never signs.",
    "",
    "Defaults come from deployments/11155111.json and config/sepolia.json.",
  ].join("\n");
}
