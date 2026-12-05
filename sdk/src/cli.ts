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
import { erc20Abi } from "./abi.js";
import { checkHook, createRpcClient } from "./check.js";
import { guardedSwap, quoteGuardedSwap } from "./swap.js";
import { listProofs } from "./proofs.js";
import { hookEnsName } from "./ens.js";
import { ShortfallError, type HookCheck, type PoolKey } from "./types.js";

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

export async function main(argv: string[], io: CliIO = defaultIO): Promise<number> {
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

  const { deployment, config } = loadRepoFiles();
  const rpcUrl =
    flagString(flags, "rpc") ?? process.env.RPC_URL ?? process.env.HOOKWATCH_RPC_URL ?? config.publicRpc;
  const hookWatch = (flagString(flags, "hookwatch") ?? deployment.hookWatch) as Address;
  const namespace = flagString(flags, "namespace");
  const noEns = flagBool(flags, "no-ens");
  const asJson = flagBool(flags, "json");
  const client = createRpcClient(rpcUrl);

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
    "  hookwatch proofs [--json] [--rpc <url>]",
    "  hookwatch swap --pool <name> [--amount <x>] [--mode protect|report] [--dry] [--json]",
    "",
    "Flags: --rpc <url>  --hookwatch <address>  --ens-rpc <url>  --namespace <name>",
    "       --private-key <anvil key>  --min-out <x>  --one-for-zero",
    "",
    "Defaults come from deployments/11155111.json and config/sepolia.json.",
  ].join("\n");
}
