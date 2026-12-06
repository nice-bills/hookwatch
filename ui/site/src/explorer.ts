// Hook Explorer: a directory of the hooks Hook Radar tracks.
// Sepolia rows come from the HookRegistry (or, until it is deployed, the two hooks in
// deployments/11155111.json) with each hook's live ENS record. Base rows are the bundled
// off-chain replay (base-scan.json): information, not proof, and no ENS reads.
import { getAddress, parseAbi, type Address } from "viem";
import { getEnsText } from "viem/ens";
import { TEXT_KEYS, hookEnsName } from "../../../sdk/src/ens.ts";
import { client, ETHERSCAN, KNOWN, NAMESPACE, UNIVERSAL_RESOLVER, readBaseScan } from "./chain.ts";
import { mountField } from "./field.ts";
import { mountWalletButton } from "./wallet.ts";
import { looksLikeHook, mountVerdict } from "./verdict.ts";

document.querySelectorAll<HTMLButtonElement>("[data-wallet]").forEach(mountWalletButton);

/** HookRegistry on Sepolia. Set the address when it is deployed; the ABI matches contracts/src/registry/HookRegistry.sol. */
export const REGISTRY = {
  address: "0xc462Ba172F57e8A8a735a4e9DAD296E1C550Bd2d" as Address | null,
  abi: parseAbi([
    "function count() view returns (uint256)",
    "function entryAt(uint256 index) view returns ((address hook, address registrant, uint64 registeredAt, string name, string description))",
    "function poolsOf(address hook) view returns ((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)[])",
  ]),
};

const DEPLOYER = "0xA9B480C2694aa3F16cd109FCD2C91aCbf3BC689F" as Address;
const FALLBACK: Entry[] = [
  { hook: KNOWN.honest, registrant: DEPLOYER, name: "Disclosed 0.30% fee hook", description: "Takes a 0.30% fee it states up front. The quote already includes it, so traders get what they were quoted.", pools: 1 },
  { hook: KNOWN.planted, registrant: DEPLOYER, name: "Planted quote-dodging hook", description: "A test hook built to cheat: it pays the quote when simulated but takes about 18% from a real swap.", pools: 1 },
];

type Entry = { hook: Address; registrant: Address; name: string; description: string; pools: number; listed?: boolean };
type Status = "clean" | "flagged" | "none" | "unreachable" | "loading";
type Row = {
  chain: "sepolia" | "base";
  hook: Address;
  ens: string;
  name: string;
  description: string;
  registrant?: Address;
  listed?: boolean; // name and description were written by whoever listed the hook
  pools?: number;
  status: Status;
  rep?: { clean: string | null; shortfalls: string | null; worst: string | null; lastProof: string | null };
  swaps?: number;
};

// Uniswap v4 permission flags live in the low 14 bits of the hook address.
const FLAGS: [string, number][] = [
  ["beforeInitialize", 13], ["afterInitialize", 12], ["beforeAddLiquidity", 11], ["afterAddLiquidity", 10],
  ["beforeRemoveLiquidity", 9], ["afterRemoveLiquidity", 8], ["beforeSwap", 7], ["afterSwap", 6],
  ["beforeDonate", 5], ["afterDonate", 4], ["beforeSwapReturnsDelta", 3], ["afterSwapReturnsDelta", 2],
  ["afterAddLiquidityReturnsDelta", 1], ["afterRemoveLiquidityReturnsDelta", 0],
];
export function permissions(hook: string) {
  const v = Number(BigInt(hook) & 0x3fffn);
  const on = FLAGS.filter(([, b]) => (v >> b) & 1).map(([n]) => n);
  return { on, changesSwap: on.includes("beforeSwapReturnsDelta") || on.includes("afterSwapReturnsDelta") };
}

const $ = <T extends Element = HTMLElement>(s: string, r: ParentNode = document) => r.querySelector<T>(s);
const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
/** Registry text is untrusted: drop control characters and newlines, swap double quotes and backticks for ', cap the length. */
const clean = (s: string, max: number) => s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]+/g, " ").replace(/["`\u201c\u201d]/g, "'").trim().slice(0, max); // a " in the text must not close our quotes
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

const NEWEST = 50; // only the newest listings: the registry is permissionless and can grow without bound
const BATCH = 8;
const DIR_TIMEOUT_MS = 15_000;

type Directory = { entries: Entry[]; fromRegistry: boolean; total: number; partial: boolean };

async function readDirectory(): Promise<Directory> {
  if (!REGISTRY.address) return { entries: FALLBACK, fromRegistry: false, total: FALLBACK.length, partial: false };
  const r = { address: REGISTRY.address, abi: REGISTRY.abi } as const;
  const total = Number(await client.readContract({ ...r, functionName: "count" }));
  const indices: number[] = [];
  for (let i = total - 1; i >= Math.max(0, total - NEWEST); i--) indices.push(i); // newest first
  const got = new Map<number, Entry>();
  let timedOut = false;
  const readOne = async (i: number) => {
    const e = await client.readContract({ ...r, functionName: "entryAt", args: [BigInt(i)] });
    const pools = await client.readContract({ ...r, functionName: "poolsOf", args: [e.hook] }).catch(() => []);
    if (!timedOut) got.set(i, { hook: getAddress(e.hook), registrant: getAddress(e.registrant), name: e.name, description: e.description, pools: pools.length, listed: true });
  };
  const all = (async () => {
    for (let k = 0; k < indices.length && !timedOut; k += BATCH) await Promise.allSettled(indices.slice(k, k + BATCH).map(readOne));
  })();
  await Promise.race([all, new Promise((res) => setTimeout(res, DIR_TIMEOUT_MS))]);
  timedOut = true;
  const entries = indices.filter((i) => got.has(i)).map((i) => got.get(i)!);
  return { entries, fromRegistry: true, total, partial: entries.length < indices.length };
}

/** The five reputation records. A thrown read means the RPC failed, which is not the same as "no record". */
async function readRep(row: Row) {
  const keys = [TEXT_KEYS.status, TEXT_KEYS.clean, TEXT_KEYS.shortfalls, TEXT_KEYS.worstGapBps, TEXT_KEYS.lastProof];
  try {
    const [status, clean, shortfalls, worst, lastProof] = await Promise.all(
      keys.map((key) => getEnsText(client, { name: row.ens, key, universalResolverAddress: UNIVERSAL_RESOLVER })),
    );
    row.rep = { clean: clean ?? null, shortfalls: shortfalls ?? null, worst: worst ?? null, lastProof: lastProof ?? null };
    row.status = status === "clean" ? "clean" : status === "flagged" ? "flagged" : "none";
  } catch {
    row.status = "unreachable";
  }
}

// ── render ─────────────────────────────────────────────────────────────
const el = (tag: string, cls?: string, text?: string) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text; // registry strings are untrusted: text only, never HTML
  return n;
};
const STATUS_TEXT: Record<Status, string> = { clean: "clean", flagged: "flagged", none: "no record", unreachable: "couldn't reach", loading: "reading ENS…" };

function statusPill(row: Row) {
  const replay = row.chain === "base";
  const text = replay
    ? row.status === "clean" ? "clean in replay" : row.status === "flagged" ? "shortfall in replay" : "no record"
    : STATUS_TEXT[row.status];
  return el("span", `ex-st ${row.status}`, text);
}

function permChips(hook: string) {
  const { on, changesSwap } = permissions(hook);
  const box = el("div", "ex-perms");
  if (changesSwap) box.append(el("span", "ex-warn", "can change swap amounts"));
  for (const n of on) box.append(el("span", `ex-perm${n.includes("ReturnsDelta") ? " delta" : ""}`, n));
  if (!on.length) box.append(el("span", "ex-perm", "no permissions"));
  box.title = `${on.length} of 14 Uniswap v4 permissions, read from the address's low 14 bits`;
  return box;
}

function card(row: Row) {
  const c = el("article", `ex-card ${row.chain}`);
  c.dataset.status = row.status;
  const top = el("div", "ex-top");
  // A registry name is whatever the lister typed: quote it, mark it as theirs, never style it as a verdict.
  const title = el("h3", "ex-name");
  if (row.listed) {
    title.append(el("q", "ex-q", clean(row.name, 32)), el("span", "ex-by mono", "name given by lister"));
  } else title.textContent = row.name;
  top.append(title, statusPill(row));
  const ens = el("p", "ex-ens mono");
  ens.innerHTML = '<svg class="ens-ic" aria-hidden="true"><use href="#lg-ens"/></svg>';
  const label = el("span");
  label.append(el("b", "", row.hook.slice(2, 10).toLowerCase() + "…"), document.createTextNode(".hooks.hookwatch.eth"));
  ens.append(label);
  if (row.chain === "base") ens.replaceChildren(el("span", "", "Base mainnet · no ENS name"));
  const addr = el("a", "ex-addr mono", short(row.hook)) as HTMLAnchorElement;
  addr.href = `${row.chain === "base" ? "https://basescan.org" : ETHERSCAN}/address/${row.hook}`;
  addr.target = "_blank";
  addr.rel = "noopener";
  c.append(top, ens);
  if (row.description) {
    const d = el("p", "ex-desc");
    if (row.listed) d.append(el("q", "", clean(row.description, 280)));
    else d.textContent = row.description;
    c.append(d);
  }
  c.append(permChips(row.hook));
  const facts = el("dl", "ex-facts mono");
  const fact = (k: string, v: string) => facts.append(el("dt", "", k), el("dd", "", v));
  if (row.chain === "sepolia") {
    const r = row.rep;
    fact("clean trades", r?.clean ?? "–");
    fact("shortfalls", r?.shortfalls ?? "–");
    fact("worst gap", r?.worst != null ? `${(Number(r.worst) / 100).toFixed(2)}%` : "–");
    fact("last proof", r?.lastProof ? `#${r.lastProof}` : "–");
  } else fact("swaps replayed", String(row.swaps ?? 0));
  c.append(facts);
  const foot = el("p", "ex-foot mono");
  foot.append(addr);
  if (row.registrant) foot.append(el("span", "", ` · listed by ${short(row.registrant)}`));
  if (row.pools != null) foot.append(el("span", "", ` · ${row.pools} pool${row.pools === 1 ? "" : "s"}`));
  c.append(foot);
  return c;
}

// ── state ──────────────────────────────────────────────────────────────
const state = { q: "", filter: "all", chain: "all", baseShown: 24 };
let sepolia: Row[] = [];
let base: Row[] = [];

function matches(r: Row) {
  const f = state.filter;
  if (f === "clean" && r.status !== "clean") return false;
  if (f === "flagged" && r.status !== "flagged") return false;
  if (f === "none" && (r.status === "clean" || r.status === "flagged")) return false;
  const q = state.q.trim().toLowerCase().replace(/^0x/, "");
  if (!q) return true;
  return [r.hook.toLowerCase().slice(2), r.ens.toLowerCase(), r.name.toLowerCase()].some((s) => s.includes(q));
}

function render() {
  const sGrid = $("[data-sepolia]")!;
  const bList = $("[data-base]")!;
  const sRows = sepolia.filter(matches);
  const bRows = base.filter(matches);
  $("[data-sec-sepolia]")!.hidden = state.chain === "base";
  $("[data-sec-base]")!.hidden = state.chain === "sepolia";
  sGrid.replaceChildren(...sRows.map(card));
  if (!sRows.length) sGrid.append(el("p", "ex-empty", sepolia.length ? "No Sepolia hook matches." : "Reading the registry…"));
  bList.replaceChildren(...bRows.slice(0, state.baseShown).map(card));
  if (!bRows.length) bList.append(el("p", "ex-empty", base.length ? "No Base hook matches." : "Loading the Base replay…"));
  const more = $<HTMLButtonElement>("[data-more]")!;
  more.hidden = bRows.length <= state.baseShown;
  more.textContent = `Show ${Math.min(24, bRows.length - state.baseShown)} more`;
  $("[data-count-sepolia]")!.textContent = String(sRows.length);
  $("[data-count-base]")!.textContent = String(bRows.length);
}

function segmented(attr: string, key: "filter" | "chain") {
  const group = $(`[${attr}]`)!;
  group.addEventListener("click", (e) => {
    const b = (e.target as Element).closest<HTMLButtonElement>("button[data-v]");
    if (!b) return;
    group.querySelectorAll("button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    state[key] = b.dataset.v!;
    render();
  });
}

async function boot() {
  mountField(reduce);
  segmented("data-filter", "filter");
  segmented("data-chain", "chain");
  const input = $<HTMLInputElement>("[data-q]")!;
  // A full hook address or ENS name also gets the live verdict card, read from ENS and the router.
  const verdict = mountVerdict($("[data-result]")!, reduce);
  let last = "";
  let t = 0;
  const check = (now: boolean) => {
    clearTimeout(t);
    const q = input.value.trim();
    if (!looksLikeHook(q)) {
      if (last) verdict.clear();
      last = "";
      return;
    }
    if (q.toLowerCase() === last) return;
    const go = () => {
      last = q.toLowerCase();
      void verdict.run(q);
    };
    if (now) go();
    else t = window.setTimeout(go, 350);
  };
  input.addEventListener("input", () => {
    state.q = input.value;
    render();
    check(false);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") check(true);
  });
  const fromLink = new URL(location.href).searchParams.get("hook");
  if (fromLink) {
    input.value = fromLink;
    state.q = fromLink;
    check(true);
  }
  $("[data-more]")!.addEventListener("click", () => {
    state.baseShown += 24;
    render();
  });
  render();

  readBaseScan()
    .then((scan) => {
      base = [...scan.hooks]
        .sort((a, b) => b.swaps - a.swaps || Number(b.pool === "clean") - Number(a.pool === "clean"))
        .map((h) => ({
          chain: "base" as const,
          hook: getAddress(h.hook),
          ens: "",
          name: `Base hook ${h.hook.slice(0, 8)}`,
          description: "",
          // Same field the main page's legend uses: the pool-level replay verdict.
          status: h.pool === "clean" ? ("clean" as const) : h.pool === "shortfall" ? ("flagged" as const) : ("none" as const),
          swaps: h.swaps,
        }));
      $("[data-base-meta]")!.textContent = `${scan.pool.hooks} hooks · ${scan.blockRange.blocks.toLocaleString("en-US")} blocks replayed`;
      render();
    })
    .catch(() => {
      $("[data-base-meta]")!.textContent = "Could not load the Base replay.";
    });

  let dir: Awaited<ReturnType<typeof readDirectory>>;
  try {
    dir = await readDirectory();
  } catch {
    dir = { entries: FALLBACK, fromRegistry: false, total: FALLBACK.length, partial: false };
  }
  $("[data-src]")!.textContent = dir.fromRegistry
    ? dir.total > dir.entries.length
      ? `Newest ${dir.entries.length} of ${dir.total} in the HookRegistry${dir.partial ? " · some entries didn't load" : ""}`
      : `${dir.total} listed in the HookRegistry`
    : "Couldn't read the registry · showing the two hooks Hook Radar deployed";
  sepolia = dir.entries.map((e) => ({
    chain: "sepolia",
    hook: e.hook,
    ens: hookEnsName(e.hook, NAMESPACE),
    name: e.name,
    description: e.description,
    registrant: e.registrant,
    listed: e.listed,
    pools: e.pools,
    status: "loading",
  }));
  render();
  // Three hooks at a time: the RPCs are public.
  const queue = [...sepolia];
  await Promise.all(
    Array.from({ length: 3 }, async () => {
      for (let r = queue.shift(); r; r = queue.shift()) {
        await readRep(r);
        render();
      }
    }),
  );
  if (REGISTRY.address) {
    const a = $<HTMLAnchorElement>("[data-reg-link]")!;
    a.href = `${ETHERSCAN}/address/${REGISTRY.address}`;
    a.textContent = short(REGISTRY.address);
  }
}

boot();
