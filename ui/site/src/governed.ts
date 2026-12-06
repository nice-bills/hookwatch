// "Governed agent" page: who holds which key, the three rules, and the live activity of Hook Radar's
// trading agent inside a Bloxchain account on Sepolia. Reads the MCP server's governed_status tool
// when it is there, else the deployment record bundled at build time. Everything is shown as text.
import "./shim.ts";
import dep from "../../../governed/deployment.sepolia.json";
import { mountField } from "./field.ts";
import { mountWalletButton } from "./wallet.ts";

const MCP = "https://hookradar-mcp.onrender.com/mcp";
const ES = "https://sepolia.etherscan.io";
type Kind = "allowed" | "held" | "approved" | "rejected";
type Item = { kind: Kind; title: string; detail: string; tx: string; pending?: boolean };
type Status = { account: string; owner: string; agent: string; broadcaster: string; policy: string; items: Item[]; pending: { txId: string; purpose: string; tx: string }[]; live: boolean };

const $ = <T extends Element = HTMLElement>(s: string) => document.querySelector(s) as T | null;
const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
const isHash = (h: unknown): h is string => typeof h === "string" && /^0x[0-9a-fA-F]{64}$/.test(h);
const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
const short = (h: string) => `${h.slice(0, 6)}…${h.slice(-4)}`;

// Plain-words labels for the known transactions (by hash); anything else gets a generic line.
const REJECT_WHY = [
  ["NoPermission", "Agent tried to transfer hwETH out of the account. It has no permission, so the account reverted."],
  ["HookFlagged", "Agent tried a routine swap through the planted, flagged hook. The policy reverted."],
  ["OverRoutineCap", "Agent tried a routine swap above the cap. The policy reverted."],
] as const;

function fromDeployment(d: any, live: boolean): Status {
  const t = d.transactions ?? {};
  const held: any[] = Array.isArray(d.heldRequests) ? d.heldRequests : [];
  const items: Item[] = [];
  for (const h of t.routineSwap ?? []) items.push({ kind: "allowed", title: "Routine swap ran", detail: "0.1 hwETH → hwUSD on the no-hook pool. Under the cap, known-safe pool: allowed at once.", tx: h });
  for (const r of held) {
    items.push({ kind: "held", title: `Request #${r.txId} held`, detail: `${String(r.purpose ?? "swapReviewed").replace("swapReviewed", "Reviewed swap:")}. Over the cap, so it waits for the owner.`, tx: r.txHash, pending: !r.resolved });
    if (r.resolved === "approved") {
      const ap = (t.approveHeld ?? [])[0];
      if (ap) items.push({ kind: "approved", title: `Owner approved #${r.txId}`, detail: "The human owner signed; the relayer submitted. The swap ran.", tx: ap });
    }
  }
  (t.rejections ?? []).forEach((h: string, i: number) => {
    const [code, why] = REJECT_WHY[i] ?? ["Rejected", "Reverted on chain."];
    items.push({ kind: "rejected", title: code, detail: why, tx: h });
  });
  const pending = held.filter((r) => !r.resolved).map((r) => ({ txId: String(r.txId), purpose: String(r.purpose ?? ""), tx: r.txHash }));
  return { account: d.account, owner: d.owner, agent: d.agent, broadcaster: d.broadcaster, policy: d.policy, items: items.filter((x) => isHash(x.tx)), pending: pending.filter((p) => isHash(p.tx)), live };
}

async function readLive(): Promise<Status | null> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const res = await fetch(MCP, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "governed_status", arguments: {} } }),
      signal: ctl.signal,
    });
    if (!res.ok) return null;
    const j = await res.json();
    if (j?.error || j?.result?.isError) return null;
    const r = j?.result?.structuredContent ?? JSON.parse(j?.result?.content?.[0]?.text ?? "null");
    if (!r || !isAddr(r.account)) return null;
    return fromDeployment({ ...dep, ...r }, true);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function el(tag: string, cls: string, text?: string) {
  const n = document.createElement(tag);
  n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
function link(href: string, text: string, cls = "") {
  const a = el("a", cls, text) as HTMLAnchorElement;
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener";
  return a;
}

function render(s: Status) {
  for (const k of ["account", "owner", "agent", "broadcaster", "policy"] as const) {
    const v = s[k];
    document.querySelectorAll<HTMLElement>(`[data-addr="${k}"]`).forEach((n) => n.replaceChildren(isAddr(v) ? link(`${ES}/address/${v}`, `${short(v)} ↗`) : "—"));
  }
  const list = $("[data-activity]")!;
  list.replaceChildren(
    ...s.items.map((it) => {
      const li = el("li", `gv-item ${it.kind}`);
      const badge = el("span", `gv-badge mono ${it.kind}`, it.pending ? "held · pending" : it.kind);
      const body = el("div", "gv-body");
      body.append(el("b", "", it.title), el("p", "", it.detail));
      li.append(badge, body, link(`${ES}/tx/${it.tx}`, `${short(it.tx)} ↗`, "gv-tx mono"));
      return li;
    }),
  );
  const q = $("[data-pending]")!;
  if (!s.pending.length) q.replaceChildren(el("p", "gv-empty mono", "Nothing waiting. The queue is empty."));
  else
    q.replaceChildren(
      ...s.pending.map((p) => {
        const row = el("div", "gv-pend");
        row.append(el("span", "gv-badge mono held", `#${p.txId}`), el("span", "", p.purpose.replace("swapReviewed", "Reviewed swap:")), el("span", "gv-wait mono", "waiting for the owner"), link(`${ES}/tx/${p.tx}`, `${short(p.tx)} ↗`, "gv-tx mono"));
        return row;
      }),
    );
  $("[data-gsrc]")!.textContent = s.live ? "Live from the Hook Radar MCP server (governed_status)" : `From the Sepolia deployment record · updated ${new Date(dep.updatedAt).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

document.documentElement.classList.add("js");
document.querySelectorAll<HTMLButtonElement>("[data-wallet]").forEach(mountWalletButton);
mountField(reduce);
render(fromDeployment(dep, false));
readLive().then((s) => s && render(s));
