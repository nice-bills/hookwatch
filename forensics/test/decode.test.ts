import { describe, expect, test } from "bun:test";
import {
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionResult,
} from "viem";
import { quoterAbi } from "../src/abi";
import {
  compareOutcome,
  computePoolId,
  decodeInitializeLog,
  decodeSwapLog,
  decodeTransferLog,
  decodeWithdrawalLog,
  DEFAULT_TOLERANCE_BPS,
  findPoolKeyInCalldata,
  gapsAgree,
  hasEarlierPoolLog,
  hookPermissions,
  parseSwapDirection,
  selectSettled,
  type PoolKey,
  type TransferEventArgs,
} from "../src/decode";
import {
  encodeKeyCalldata,
  makeInitializeLog,
  makeSwapLog,
  makeTransferLog,
  makeWithdrawalLog,
} from "./helpers";

// Real Base pool observed during development (Initialize event, block ~66360000).
const REAL_BASE_KEY: PoolKey = {
  currency0: "0x0E633Cb6DF8917127e7D082d5aF2Ba99D3cB5661",
  currency1: "0x4200000000000000000000000000000000000006",
  fee: 0,
  tickSpacing: 60,
  hooks: "0xBDF938149ac6a781F94FAa0ed45E6A0e984c6544",
};

describe("PoolId", () => {
  test("matches a real Base v4 pool id", () => {
    expect(computePoolId(REAL_BASE_KEY)).toBe(
      "0x365c4cf75775257fd8d53c431c47b015149a6ba878dec70dc996c923e0d5c579",
    );
  });
});

describe("hook permissions", () => {
  test("decodes the Hooks.sol doc example 0x...2400", () => {
    const p = hookPermissions("0x0000000000000000000000000000000000002400");
    expect(p.bits).toBe("0x2400");
    expect(p.names).toEqual(["beforeInitialize", "afterAddLiquidity"]);
    expect(p.hasSwapDelta).toBe(false);
  });

  test("decodes a real delta-returning hook", () => {
    const p = hookPermissions("0x5CBa469B3E3A48B4Ba2F0e3585C63A215891a145");
    expect(p.bits).toBe("0x2145");
    expect(p.beforeSwapReturnsDelta).toBe(false);
    expect(p.afterSwapReturnsDelta).toBe(true);
    expect(p.hasSwapDelta).toBe(true);
    expect(p.names).toContain("afterSwap");
    expect(p.names).toContain("afterSwapReturnsDelta");
  });

  test("detects before-swap delta permission", () => {
    const p = hookPermissions("0x0000000000000000000000000000000000000088");
    expect(p.beforeSwapReturnsDelta).toBe(true);
    expect(p.afterSwapReturnsDelta).toBe(false);
    expect(p.hasSwapDelta).toBe(true);
  });

  test("no hook address is all zero flags", () => {
    const p = hookPermissions("0x0000000000000000000000000000000000000000");
    expect(p.bits).toBe("0x0");
    expect(p.names).toEqual([]);
  });
});

describe("swap direction", () => {
  test("receiving currency0 while paying currency1 is oneForZero", () => {
    const d = parseSwapDirection(
      179103311653796377n,
      -565426862312411754701074n,
    );
    expect(d).not.toBeNull();
    expect(d!.zeroForOne).toBe(false);
    expect(d!.amountIn).toBe(565426862312411754701074n);
    expect(d!.eventOut).toBe(179103311653796377n);
    expect(d!.inputIndex).toBe(1);
    expect(d!.outputIndex).toBe(0);
  });

  test("receiving currency1 while paying currency0 is zeroForOne", () => {
    const d = parseSwapDirection(
      -28231845491569354n,
      2291771404506479720564974n,
    );
    expect(d).not.toBeNull();
    expect(d!.zeroForOne).toBe(true);
    expect(d!.amountIn).toBe(28231845491569354n);
    expect(d!.eventOut).toBe(2291771404506479720564974n);
  });

  test("rejects zero and same-sign events", () => {
    expect(parseSwapDirection(0n, 0n)).toBeNull();
    expect(parseSwapDirection(5n, 6n)).toBeNull();
    expect(parseSwapDirection(-5n, -6n)).toBeNull();
  });
});

describe("log decoding", () => {
  const poolKey = REAL_BASE_KEY;
  const id = computePoolId(poolKey);

  test("decodes a v4 Swap log", () => {
    const log = makeSwapLog({
      id,
      sender: "0x6fF5693b99212Da76ad316178A184AB56D299b43",
      amount0: 1n,
      amount1: -2n,
    });
    const decoded = decodeSwapLog(log);
    expect(decoded).not.toBeNull();
    expect(decoded!.id).toBe(id);
    expect(decoded!.amount0).toBe(1n);
    expect(decoded!.amount1).toBe(-2n);
  });

  test("decodes Initialize and Transfer logs", () => {
    const init = decodeInitializeLog(makeInitializeLog({ key: poolKey }));
    expect(init).not.toBeNull();
    expect(init!.hooks).toBe(poolKey.hooks);
    expect(init!.tickSpacing).toBe(60);
    expect(init!.fee).toBe(0);

    const transfer = decodeTransferLog(
      makeTransferLog({
        token: poolKey.currency0,
        from: "0x0000000000000000000000000000000000000001",
        to: "0x0000000000000000000000000000000000000002",
        value: 42n,
      }),
    );
    expect(transfer).not.toBeNull();
    expect(transfer!.token).toBe(poolKey.currency0);
    expect(transfer!.value).toBe(42n);
  });

  test("ignores other event topics", () => {
    const log = makeSwapLog({
      id,
      sender: poolKey.hooks,
      amount0: 1n,
      amount1: -2n,
    });
    expect(decodeTransferLog(log)).toBeNull();
  });

  test("decodes a WETH9 Withdrawal, not a Transfer to 0x0", () => {
    const log = makeWithdrawalLog({
      token: "0x4200000000000000000000000000000000000006",
      src: "0x6fF5693b99212Da76ad316178A184AB56D299b43",
      wad: 123n,
    });
    const w = decodeWithdrawalLog(log);
    expect(w).not.toBeNull();
    expect(w!.wad).toBe(123n);
    expect(decodeTransferLog(log)).toBeNull();
  });
});

describe("settled selection", () => {
  const token = "0x0E633Cb6DF8917127e7D082d5aF2Ba99D3cB5661";
  const user = "0xF8c6ae236ae239052592909f2c460bec5626c96e";
  const router = "0x6fF5693b99212Da76ad316178A184AB56D299b43";
  const other = "0x00000000000000000000000000000000000000ff";

  function transfer(
    to: string,
    value: bigint,
    from = router,
    t = token,
  ): TransferEventArgs {
    return {
      token: t as `0x${string}`,
      from: from as `0x${string}`,
      to: to as `0x${string}`,
      value,
    };
  }

  test("prefers the final user transfer over the router leg", () => {
    const r = selectSettled(
      [transfer(router, 1000n), transfer(user, 990n)],
      token,
      [user, router],
    );
    expect(r.settled).toBe(990n);
    expect(r.recipient).toBe(user);
    expect(r.transferCount).toBe(1);
  });

  test("falls back to the swap sender when the user got nothing", () => {
    const r = selectSettled([transfer(router, 1000n)], token, [user, router]);
    expect(r.settled).toBe(1000n);
    expect(r.recipient).toBe(router);
  });

  test("sums split transfers to the same recipient", () => {
    const r = selectSettled(
      [transfer(user, 400n), transfer(user, 600n)],
      token,
      [user, router],
    );
    expect(r.settled).toBe(1000n);
    expect(r.transferCount).toBe(2);
  });

  test("ignores other tokens and other recipients", () => {
    const r = selectSettled(
      [transfer(user, 5000n, router, other), transfer(other, 7000n)],
      token,
      [user, router],
    );
    expect(r.settled).toBeNull();
  });
});

describe("quote comparison", () => {
  test("clean when settled equals quoted", () => {
    const c = compareOutcome({
      quoted: 1000n,
      settled: 1000n,
      eventOut: 1000n,
      poolStateUnchanged: true,
    });
    expect(c.verdict).toBe("clean");
    expect(c.gapVsQuote).toBe(0n);
    expect(c.gapBps).toBe(0);
    expect(c.hookTakeFromEvent).toBe(0n);
  });

  test("shortfall when settled is below quoted", () => {
    const c = compareOutcome({
      quoted: 1000n,
      settled: 900n,
      eventOut: 1000n,
      poolStateUnchanged: true,
    });
    expect(c.verdict).toBe("shortfall");
    expect(c.gapVsQuote).toBe(-100n);
    expect(c.gapBps).toBe(-1000);
    expect(c.hookTakeFromEvent).toBe(100n);
  });

  test("state not identical reports the gap but no proof", () => {
    const c = compareOutcome({
      quoted: 1000n,
      settled: 900n,
      eventOut: 1000n,
      poolStateUnchanged: false,
    });
    expect(c.verdict).toBe("unknown");
    expect(c.gapVsQuote).toBe(-100n);
    expect(c.gapBps).toBe(-1000);
  });

  test("unknown when settled is not observable", () => {
    const c = compareOutcome({
      quoted: 1000n,
      settled: null,
      eventOut: 1000n,
      poolStateUnchanged: true,
    });
    expect(c.verdict).toBe("unknown");
    expect(c.gapVsQuote).toBeNull();
    expect(c.hookTakeFromEvent).toBeNull();
  });

  test("one-wei rounding dust inside the bps tolerance is clean", () => {
    const quoted = 1_000_000n; // tolerance at 0.1 bps = 10 wei
    const c = compareOutcome({
      quoted,
      settled: quoted - 1n,
      eventOut: quoted,
      poolStateUnchanged: true,
    });
    expect(c.verdict).toBe("clean");
    expect(c.withinTolerance).toBe(true);
    expect(DEFAULT_TOLERANCE_BPS).toBe(0.1);
  });

  test("a real shortfall is outside the tolerance", () => {
    const quoted = 1_000_000n;
    const c = compareOutcome({
      quoted,
      settled: quoted - 11n,
      eventOut: quoted,
      poolStateUnchanged: true,
    });
    expect(c.verdict).toBe("shortfall");
  });

  test("a payout above the quote by more than the tolerance is not clean", () => {
    const quoted = 1_000_000n; // 0.1 bps = 10 wei
    const c = compareOutcome({
      quoted,
      settled: quoted + 11n,
      eventOut: quoted + 11n,
      poolStateUnchanged: true,
    });
    expect(c.verdict).toBe("unknown");
    expect(c.aboveTolerance).toBe(true);
    expect(c.withinTolerance).toBe(false);
    expect(c.reason).toBe("quote did not reproduce");
    expect(c.gapVsQuote).toBe(11n);
  });

  test("a payout above the quote inside the tolerance is clean", () => {
    const quoted = 1_000_000n;
    const c = compareOutcome({
      quoted,
      settled: quoted + 1n,
      eventOut: quoted + 1n,
      poolStateUnchanged: true,
    });
    expect(c.verdict).toBe("clean");
    expect(c.reason).toBeNull();
  });

  test("gapsAgree requires the same gap, not just the same verdict", () => {
    const quoted = 1_000_000n;
    // Two different shortfalls, 100 bps apart: both "shortfall", not the same.
    expect(gapsAgree(-10_000n, -11_000n, quoted)).toBe(false);
    // One wei apart is inside the 0.1 bps (10 wei) tolerance.
    expect(gapsAgree(-10_000n, -10_001n, quoted)).toBe(true);
  });
});

describe("same-block pre-state", () => {
  test("detects an earlier PoolManager log for the pool", () => {
    expect(hasEarlierPoolLog([{ logIndex: 3 }, { logIndex: 10 }], 10)).toBe(
      true,
    );
    expect(hasEarlierPoolLog([{ logIndex: 10 }, { logIndex: 11 }], 10)).toBe(
      false,
    );
    expect(hasEarlierPoolLog([{ logIndex: null }, { logIndex: 10 }], 10)).toBe(
      false,
    );
  });
});

describe("PoolKey recovery from calldata", () => {
  test("finds a key at an ABI-aligned offset", () => {
    const input = encodeKeyCalldata(REAL_BASE_KEY);
    expect(findPoolKeyInCalldata(input, computePoolId(REAL_BASE_KEY))).toEqual(
      REAL_BASE_KEY,
    );
  });

  test("finds a key nested at an arbitrary byte offset", () => {
    const encoded = encodeKeyCalldata(REAL_BASE_KEY, "0x").slice(2);
    const input =
      `0x${"ab".repeat(3)}${encoded}${"cd".repeat(5)}` as `0x${string}`;
    expect(findPoolKeyInCalldata(input, computePoolId(REAL_BASE_KEY))).toEqual(
      REAL_BASE_KEY,
    );
  });

  test("finds a compact key that omits native currency0", () => {
    const nativeKey: PoolKey = {
      currency0: "0x0000000000000000000000000000000000000000",
      currency1: REAL_BASE_KEY.currency1,
      fee: REAL_BASE_KEY.fee,
      tickSpacing: REAL_BASE_KEY.tickSpacing,
      hooks: REAL_BASE_KEY.hooks,
    };
    const compact = encodeAbiParameters(
      [
        { type: "address" },
        { type: "uint24" },
        { type: "int24" },
        { type: "address" },
      ],
      [
        nativeKey.currency1,
        nativeKey.fee,
        nativeKey.tickSpacing,
        nativeKey.hooks,
      ],
    );
    const input = `0x${"aa".repeat(5)}${compact.slice(2)}` as `0x${string}`;
    expect(findPoolKeyInCalldata(input, computePoolId(nativeKey))).toEqual(
      nativeKey,
    );
  });

  test("returns null for a different pool id", () => {
    const input = encodeKeyCalldata(REAL_BASE_KEY);
    const other = "0x" + "11".repeat(32);
    expect(findPoolKeyInCalldata(input, other as `0x${string}`)).toBeNull();
  });

  test("returns null for empty calldata", () => {
    expect(
      findPoolKeyInCalldata(undefined, computePoolId(REAL_BASE_KEY)),
    ).toBeNull();
    expect(findPoolKeyInCalldata("0x", computePoolId(REAL_BASE_KEY))).toBeNull();
  });
});

describe("quoter ABI fixture", () => {
  test("encodes/decodes the documented V4Quoter return", () => {
    const data = encodeFunctionResult({
      abi: quoterAbi,
      functionName: "quoteExactInputSingle",
      result: [123n, 456n],
    });
    const decoded = decodeFunctionResult({
      abi: quoterAbi,
      functionName: "quoteExactInputSingle",
      data,
    }) as unknown as readonly [bigint, bigint];
    expect(decoded[0]).toBe(123n);
    expect(decoded[1]).toBe(456n);
  });
});
