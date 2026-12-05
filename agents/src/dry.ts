import type { Address } from "viem";
import {
  ShortfallError,
  ZERO_RECORD,
  type ChainClient,
  type Deployment,
  type GuardedSwapArgs,
  type GuardedSwapResult,
  type HookRecordView,
  type Pool,
  type PoolKey,
  type ShortfallProofView,
} from "./types";

export const ANVIL_ACCOUNT_0: Address = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const ONE = 10n ** 18n;

function sameKey(a: PoolKey, b: PoolKey): boolean {
  return (
    a.currency0.toLowerCase() === b.currency0.toLowerCase() &&
    a.currency1.toLowerCase() === b.currency1.toLowerCase() &&
    a.fee === b.fee &&
    a.tickSpacing === b.tickSpacing &&
    a.hooks.toLowerCase() === b.hooks.toLowerCase()
  );
}

/**
 * In-memory stand-in for the Hook Radar router plus the chain, driven by
 * fixtures/deployments.example.json. Used by `bun src/demo.ts --dry` and by tests.
 *
 * A pool's quote comes from `quoteOutPer1e18`; its settlement from `settlementBps`.
 * `settlementBps: 8200` means a hook that quotes 100 but pays 82 (18% take).
 * State (records, proofs, balances) evolves across swaps exactly like the contract,
 * so the canary's report is visible to the trader.
 */
export class DryChain implements ChainClient {
  readonly kind = "dry" as const;
  readonly hookWatch: Address;
  private readonly pools: Pool[];
  private readonly owner: Address;
  private readonly balances = new Map<string, bigint>();
  private readonly allowances = new Map<string, bigint>();
  private readonly records = new Map<string, HookRecordView>();
  private readonly proofs: ShortfallProofView[] = [];
  private readonly seen: Address[] = [];
  private block = 19_000_000n;

  constructor(opts: { deployment: Deployment; account?: Address; startingBalance?: bigint }) {
    this.hookWatch = opts.deployment.hookWatch;
    this.pools = opts.deployment.pools;
    this.owner = opts.account ?? ANVIL_ACCOUNT_0;
    const startingBalance = opts.startingBalance ?? 1_000_000n * ONE;
    for (const token of Object.values(opts.deployment.tokens)) {
      this.balances.set(this.balanceKey(token.address, this.owner), startingBalance);
    }
  }

  account(): Address {
    return this.owner;
  }

  async record(hook: Address): Promise<HookRecordView> {
    return { ...(this.records.get(hook.toLowerCase()) ?? ZERO_RECORD) };
  }

  async isFlagged(hook: Address): Promise<boolean> {
    const record = this.records.get(hook.toLowerCase());
    return (record?.shortfalls ?? 0n) > 0n;
  }

  async proof(id: bigint): Promise<ShortfallProofView> {
    const found = this.proofs[Number(id)];
    if (!found) throw new Error(`DryChain: no proof ${id} (count ${this.proofs.length})`);
    return { ...found };
  }

  async proofCount(): Promise<bigint> {
    return BigInt(this.proofs.length);
  }

  async hooksSeen(): Promise<Address[]> {
    return [...this.seen];
  }

  async quote(key: PoolKey, zeroForOne: boolean, amountIn: bigint): Promise<bigint> {
    const pool = this.findPool(key);
    return this.quoteSync(pool, zeroForOne, amountIn);
  }

  async guardedSwap(args: GuardedSwapArgs): Promise<GuardedSwapResult> {
    const pool = this.findPool(args.key);
    const quoted = this.quoteSync(pool, args.zeroForOne, args.amountIn);
    const tokenIn = args.zeroForOne ? pool.currency0 : pool.currency1;
    const tokenOut = args.zeroForOne ? pool.currency1 : pool.currency0;
    const balance = this.balanceOfSync(tokenIn, this.owner);
    if (balance < args.amountIn) {
      throw new Error(`DryChain: insufficient ${tokenIn} (have ${balance}, need ${args.amountIn})`);
    }

    const settlementBps = BigInt(pool.settlementBps ?? 10_000);
    if (settlementBps < 0n || settlementBps > 1_000_000n) {
      throw new Error(`DryChain: nonsensical settlementBps for ${pool.label}`);
    }
    const settled = (quoted * settlementBps) / 10_000n;

    const clean = settled >= quoted;
    if (!clean && args.mode === "Protect") {
      // The contract compares before enforcing minOut, so a shortfall in Protect
      // mode is Shortfall(...), not MinOutNotMet(...). Nothing is recorded.
      throw new ShortfallError(pool.hooks, quoted, settled);
    }

    if (settled < args.minOut) {
      const error = new Error(`MinOutNotMet(settled=${settled}, minOut=${args.minOut})`);
      error.name = "MinOutNotMet";
      throw error;
    }

    this.block += 1n;
    this.noteHookSeen(pool.hooks);

    let proofId: bigint | undefined;
    if (!clean) {
      proofId = BigInt(this.proofs.length);
      const gapBps = quoted === 0n ? 0n : ((quoted - settled) * 10_000n) / quoted;
      const record = this.records.get(pool.hooks.toLowerCase()) ?? { ...ZERO_RECORD };
      record.shortfalls += 1n;
      if (gapBps > record.worstGapBps) record.worstGapBps = gapBps;
      record.lastShortfallBlock = this.block;
      this.records.set(pool.hooks.toLowerCase(), record);
      this.proofs.push({
        proofId,
        hook: pool.hooks,
        poolId: pool.poolId,
        trader: this.owner,
        zeroForOne: args.zeroForOne,
        amountIn: args.amountIn,
        quoted,
        settled,
        blockNumber: this.block,
      });
    } else {
      const record = this.records.get(pool.hooks.toLowerCase()) ?? { ...ZERO_RECORD };
      record.cleanTrades += 1n;
      this.records.set(pool.hooks.toLowerCase(), record);
    }

    this.balances.set(this.balanceKey(tokenIn, this.owner), balance - args.amountIn);
    this.balances.set(
      this.balanceKey(tokenOut, this.owner),
      this.balanceOfSync(tokenOut, this.owner) + settled,
    );

    return { quoted, settled, clean, proofId };
  }

  async balanceOf(token: Address, owner: Address): Promise<bigint> {
    return this.balanceOfSync(token, owner);
  }

  async ensureApproval(token: Address, spender: Address, amount: bigint): Promise<void> {
    const key = `${token.toLowerCase()}:${spender.toLowerCase()}:${this.owner.toLowerCase()}`;
    if ((this.allowances.get(key) ?? 0n) < amount) this.allowances.set(key, amount);
  }

  /** Test helper: pretend a hook already has a record (e.g. written by another router). */
  seedRecord(hook: Address, partial: Partial<HookRecordView>): void {
    this.records.set(hook.toLowerCase(), { ...ZERO_RECORD, ...partial });
  }

  /** Test helper: force a token balance. */
  seedBalance(token: Address, owner: Address, amount: bigint): void {
    this.balances.set(this.balanceKey(token, owner), amount);
  }

  private findPool(key: PoolKey): Pool {
    const pool = this.pools.find((p) => sameKey(p, key));
    if (!pool) throw new Error(`DryChain: unknown pool (${key.currency0}/${key.currency1} ${key.fee})`);
    return pool;
  }

  private quoteSync(pool: Pool, zeroForOne: boolean, amountIn: bigint): bigint {
    if (zeroForOne !== (pool.zeroForOne ?? true)) {
      // Dry mode only models the pool's default direction at the configured rate.
      // Reverse direction uses an inverse rate so tests can still exercise it.
      const rate = pool.quoteOutPer1e18 ?? ONE;
      return (amountIn * ONE) / rate;
    }
    return (amountIn * (pool.quoteOutPer1e18 ?? ONE)) / ONE;
  }

  private noteHookSeen(hook: Address): void {
    if (!this.seen.some((h) => h.toLowerCase() === hook.toLowerCase())) this.seen.push(hook);
  }

  private balanceOfSync(token: Address, owner: Address): bigint {
    return this.balances.get(this.balanceKey(token, owner)) ?? 0n;
  }

  private balanceKey(token: Address, owner: Address): string {
    return `${token.toLowerCase()}:${owner.toLowerCase()}`;
  }
}
