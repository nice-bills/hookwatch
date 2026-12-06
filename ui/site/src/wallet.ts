// Wallet swaps, Sepolia only (docs/ASK-AGENT-SPEC.md, "Wallet swaps").
// The agent only prepares unsigned transactions; the visitor signs each one in their own
// injected wallet (EIP-1193), one click per transaction, in order. Nothing is ever sent
// automatically, nothing is sent off Sepolia, and only transactions to Hook Radar's own
// contracts are offered.
import { formatUnits, getAddress, isAddress, type Address } from "viem";
import { hookEnsName } from "../../../sdk/src/ens.ts";
import { ETHERSCAN, NAMESPACE, ROUTER } from "./chain.ts";

type Eip1193 = { request(a: { method: string; params?: unknown[] }): Promise<any>; on?(e: string, f: (x: any) => void): void };

export const SEPOLIA_ID = 11155111;
const SEPOLIA_HEX = "0xaa36a7";
export const FAUCET = "0x5d39a8b1b4cDd53966bEc0414A5614025F5e6f35" as Address;
const TOKENS: Record<string, string> = {
  "0x7f6af2cfdb054dc2aea53f080ea21e8af92251ab": "hwETH",
  "0xbff633e3b4e1f0c9bd76f734062aed0fa677ce8e": "hwUSD",
};
/** The only contracts a step may call: the faucet, the router and the two demo tokens. */
const ALLOWED_TO = new Set([FAUCET.toLowerCase(), ROUTER.toLowerCase(), ...Object.keys(TOKENS)]);
const GAS_FAUCET = "https://cloud.google.com/application/web3/faucet/ethereum/sepolia";

export type SwapStep = { label: string; to: string; data: string; value?: string };
export type PreparedSwap = {
  chainId: number;
  router: string;
  poolKey: { currency0: string; currency1: string; fee: number; tickSpacing: number; hooks: string };
  zeroForOne: boolean;
  amountIn: string;
  quotedOut: string;
  minOut: string;
  mode: number;
  steps: SwapStep[];
};

const provider = (): Eip1193 | null => (window as any).ethereum ?? null;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function el(tag: string, cls: string, text?: string) {
  const n = document.createElement(tag);
  n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

// ── connection ─────────────────────────────────────────────────────────
let account: Address | null = null;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((f) => f());
export const currentWallet = () => account;
export const onWalletChange = (f: () => void) => listeners.add(f);

async function ensureSepolia(p: Eip1193) {
  if ((await p.request({ method: "eth_chainId" })) === SEPOLIA_HEX) return;
  try {
    await p.request({ method: "wallet_switchEthereumChain", params: [{ chainId: SEPOLIA_HEX }] });
  } catch (e: any) {
    if (e?.code !== 4902) throw e;
    await p.request({
      method: "wallet_addEthereumChain",
      params: [
        {
          chainId: SEPOLIA_HEX,
          chainName: "Sepolia",
          nativeCurrency: { name: "Sepolia Ether", symbol: "ETH", decimals: 18 },
          rpcUrls: ["https://ethereum-sepolia-rpc.publicnode.com"],
          blockExplorerUrls: [ETHERSCAN],
        },
      ],
    });
  }
}

export async function connect(): Promise<Address> {
  const p = provider();
  if (!p) throw new Error("No browser wallet found. Install one such as MetaMask, then reload.");
  const accs: string[] = await p.request({ method: "eth_requestAccounts" });
  if (!accs[0] || !isAddress(accs[0])) throw new Error("The wallet did not share an account.");
  account = getAddress(accs[0]);
  await ensureSepolia(p);
  changed();
  return account;
}

let restored = false;
/** Shows an already-connected account without a prompt (eth_accounts never opens the wallet). */
function restore() {
  if (restored) return;
  restored = true;
  provider()
    ?.request({ method: "eth_accounts" })
    .then((a: string[]) => {
      if (!account && a?.[0] && isAddress(a[0])) {
        account = getAddress(a[0]);
        changed();
      }
    })
    .catch(() => {});
}

let watching = false;
export function mountWalletButton(btn: HTMLButtonElement) {
  const label = () => (btn.dataset.short && matchMedia("(max-width: 560px)").matches ? btn.dataset.short : "Connect wallet");
  const paint = () => {
    btn.textContent = account ? short(account) : label();
    btn.classList.toggle("on", !!account);
    btn.title = account ? `${account} on Sepolia` : "Connect a browser wallet (Sepolia)";
  };
  btn.addEventListener("click", async () => {
    if (account) return;
    btn.disabled = true;
    try {
      await connect();
    } catch (e: any) {
      btn.textContent = e?.message?.startsWith("No browser wallet") ? "No wallet found" : "Connect failed";
      btn.title = e?.message ?? "";
      setTimeout(paint, 2400);
    } finally {
      btn.disabled = false;
    }
  });
  const p = provider();
  if (!watching) {
    watching = true;
    p?.on?.("accountsChanged", (a: string[]) => {
      account = a[0] && isAddress(a[0]) ? getAddress(a[0]) : null;
      changed();
    });
  }
  onWalletChange(paint);
  paint();
  restore();
}

// ── review & sign ──────────────────────────────────────────────────────
const fmt = (v: string) => {
  if (!/^\d+$/.test(v)) return v; // already a decimal string
  const n = Number(formatUnits(BigInt(v), 18));
  return n.toLocaleString("en-US", { maximumFractionDigits: 4 });
};
const sym = (a: string) => TOKENS[a.toLowerCase()] ?? short(a);

/** Checks the agent's prepared swap before anything is offered for signing. */
export function validSwap(s: any): s is PreparedSwap {
  return (
    s &&
    s.chainId === SEPOLIA_ID &&
    s.router?.toLowerCase() === ROUTER.toLowerCase() &&
    Array.isArray(s.steps) &&
    s.steps.length > 0 &&
    s.steps.length <= 3 &&
    s.steps.every(
      (st: any) =>
        typeof st?.to === "string" &&
        ALLOWED_TO.has(st.to.toLowerCase()) &&
        typeof st.data === "string" &&
        /^0x[0-9a-fA-F]*$/.test(st.data) &&
        (st.value == null || BigInt(st.value) === 0n),
    )
  );
}

async function receipt(p: Eip1193, hash: string): Promise<"success" | "reverted" | "timeout"> {
  for (let i = 0; i < 90; i++) {
    const r = await p.request({ method: "eth_getTransactionReceipt", params: [hash] }).catch(() => null);
    if (r) return r.status === "0x1" ? "success" : "reverted";
    await wait(2000);
  }
  return "timeout";
}

export function swapCard(s: PreparedSwap): HTMLElement {
  const card = el("div", "swap-card");
  const tokenIn = s.zeroForOne ? s.poolKey.currency0 : s.poolKey.currency1;
  const tokenOut = s.zeroForOne ? s.poolKey.currency1 : s.poolKey.currency0;
  const hook = s.poolKey.hooks;
  const pool = /^0x0{40}$/i.test(hook) ? "no hook (plain pool)" : hookEnsName(getAddress(hook), NAMESPACE);

  const head = el("div", "swap-head");
  head.append(el("strong", "", "Review & sign"), el("span", "swap-net mono", "Sepolia"));
  const dl = el("dl", "swap-dl mono");
  const row = (k: string, v: string) => dl.append(el("dt", "", k), el("dd", "", v));
  row("Pool", pool);
  row("You pay", `${fmt(s.amountIn)} ${sym(tokenIn)}`);
  row("Quoted out", `${fmt(s.quotedOut)} ${sym(tokenOut)}`);
  row("Min out", `${fmt(s.minOut)} ${sym(tokenOut)}`);
  const protect = el("p", "swap-protect", "Protect mode: the router reverts if the hook underpays.");
  const list = el("ol", "swap-steps");
  const gas = el("p", "swap-gas");
  gas.append("You need a little Sepolia ETH for gas. ");
  const ga = el("a", "", "Get some from a faucet") as HTMLAnchorElement;
  ga.href = GAS_FAUCET;
  ga.target = "_blank";
  ga.rel = "noopener";
  gas.append(ga, ".");
  card.append(head, dl, protect, list, gas);

  let next = 0;
  const items = s.steps.map((st, i) => {
    const li = el("li", "swap-step");
    const name = el("span", "st-label", st.label || `Step ${i + 1}`);
    const btn = el("button", "btn sm st-btn", "Sign") as HTMLButtonElement;
    btn.type = "button";
    const status = el("span", "st-status mono", "");
    li.append(el("span", "st-n mono", String(i + 1)), name, status, btn);
    list.append(li);
    return { li, btn, status, st };
  });

  const paint = () =>
    items.forEach((it, i) => {
      const done = it.li.classList.contains("ok");
      it.btn.hidden = done;
      it.btn.disabled = i !== next;
      it.btn.textContent = i === next && !currentWallet() ? "Connect wallet" : "Sign";
      it.btn.classList.toggle("lime", i === next);
    });
  onWalletChange(paint);

  items.forEach((it, i) =>
    it.btn.addEventListener("click", async () => {
      if (i !== next) return;
      const p = provider();
      it.btn.disabled = true;
      try {
        if (!currentWallet()) {
          await connect();
          paint();
          return; // connecting is its own click; signing is the next one
        }
        if (!p) throw new Error("No browser wallet found.");
        if ((await p.request({ method: "eth_chainId" })) !== SEPOLIA_HEX) {
          await ensureSepolia(p);
          if ((await p.request({ method: "eth_chainId" })) !== SEPOLIA_HEX) throw new Error("Switch your wallet to Sepolia first.");
        }
        it.status.textContent = "confirm in wallet…";
        const hash: string = await p.request({
          method: "eth_sendTransaction",
          params: [{ from: currentWallet(), to: it.st.to, data: it.st.data, value: "0x0" }],
        });
        const link = el("a", "", "pending ↗") as HTMLAnchorElement;
        link.href = `${ETHERSCAN}/tx/${hash}`;
        link.target = "_blank";
        link.rel = "noopener";
        it.status.replaceChildren(link);
        const r = await receipt(p, hash);
        if (r === "success") {
          it.li.classList.add("ok");
          link.textContent = "done ↗";
          next++;
        } else {
          it.li.classList.add("bad");
          link.textContent = r === "reverted" ? "reverted ↗" : "still pending ↗";
          if (r === "reverted" && /swap/i.test(it.st.label)) it.status.append(" · the router refused it, so no tokens moved");
        }
      } catch (e: any) {
        it.status.textContent = e?.code === 4001 ? "you rejected it" : e?.message?.slice(0, 80) || "failed";
      }
      paint();
    }),
  );
  paint();
  return card;
}
