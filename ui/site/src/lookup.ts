// "Look up a hook": its own page. The ENS path lights label by label, then the verdict lands.
import "./shim.ts";
import { ETHERSCAN, KNOWN, NAMESPACE, lookup, type Lookup } from "./chain.ts";
import { hookEnsName } from "../../../sdk/src/ens.ts";
import { mountField } from "./field.ts";
import { mountWalletButton } from "./wallet.ts";

const $ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) =>
  root.querySelector(sel) as T | null;
const $$ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) =>
  [...root.querySelectorAll(sel)] as T[];
const reduce = matchMedia("(prefers-reduced-motion: reduce)");
const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const ensApp = (name: string) => `https://sepolia.app.ens.domains/${name}`;

document.documentElement.classList.add("js");
$$<HTMLButtonElement>("[data-wallet]").forEach(mountWalletButton);
mountField(reduce.matches);

/* ── Lookup: the ENS path lights label by label, then the verdict lands ── */
const form = $<HTMLFormElement>("[data-lookup-form]")!;
const input = $<HTMLInputElement>("#q")!;
const out = $("[data-result]")!;
const submit = $<HTMLButtonElement>("button[type=submit]", form)!;
const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]; // cli-spinners "dots"
const HEX40 = /^(0x)?[0-9a-fA-F]{40}$/;
const STEP_MS = 170;
let seq = 0;
let started = false;

function scramble(el: HTMLElement, text: string) {
  if (reduce.matches) {
    el.textContent = text;
    return;
  }
  const glyphs = "ABCDEFGHJKLMNPQRSTUVWXYZ#%&*/";
  const t0 = performance.now();
  const dur = 480;
  const frame = (t: number) => {
    const p = Math.min(1, (t - t0) / dur);
    const settled = Math.floor(p * text.length);
    el.textContent = [...text].map((c, i) => (i < settled ? c : glyphs[(Math.random() * glyphs.length) | 0])).join("");
    if (p < 1) requestAnimationFrame(frame);
    else el.textContent = text;
  };
  requestAnimationFrame(frame);
  setTimeout(() => (el.textContent = text), dur + 120);
}

const NOTES: Record<string, string> = {
  flagged: "It paid less than it quoted. Don’t swap through it.",
  clean: "It paid exactly what it quoted, every time.",
  unknown: "Never seen. Not vouched for.",
};

/** The labels a name resolves through, child first: hook hex → hooks → hookwatch.eth. */
function pathLabels(q: string): string[] | null {
  const v = q.trim().toLowerCase();
  if (HEX40.test(v)) {
    const hex = v.replace(/^0x/, "");
    return [`${hex.slice(0, 8)}…${hex.slice(-4)}`, "hooks", "hookwatch.eth"];
  }
  if (!v.includes(".")) return null;
  const parts = v.split(".").filter(Boolean);
  if (v.endsWith(".hooks.hookwatch.eth") && parts.length === 4) {
    const hex = parts[0]!;
    return [hex.length > 14 ? `${hex.slice(0, 8)}…${hex.slice(-4)}` : hex, "hooks", "hookwatch.eth"];
  }
  if (parts.length < 2) return null;
  return [...parts.slice(0, -2), parts.slice(-2).join(".")].map((l) => (l.length > 16 ? `${l.slice(0, 12)}…` : l));
}

function renderPath(labels: string[] | null) {
  if (!labels) return "";
  const nodes = [...labels.map((l) => esc(l)), "records"];
  return `<div class="rpath mono" aria-hidden="true">${nodes
    .map((n, k) => `<span class="rg">${k ? `<i class="rl" style="--k:${k - 1}"></i>` : ""}<span class="rn${k === nodes.length - 1 ? " rec" : ""}" style="--k:${k}">${n}</span></span>`)
    .join("")}</div>`;
}

function renderResult(r: Lookup) {
  const body = $(".rbody", out)!;
  const label = r.ensName.split(".")[0]!;
  const rec = r.ensStatus
    ? `<span class="tv ${esc(r.ensStatus)}">"${esc(r.ensStatus)}"</span><span class="dim">read from ENS just now</span>`
    : `<span class="dim">ENS did not answer. Verdict from the router alone.</span>`;
  body.innerHTML = `
    <div class="land">
      <p class="ens-line mono"><svg class="ens-ic" aria-hidden="true"><use href="#lg-ens"/></svg><span>${r.resolvedFrom ? `${esc(r.resolvedFrom)} → ` : ""}<b>${esc(label)}</b>.hooks.hookwatch.eth</span></p>
      <span class="verdict-word ${r.status}" data-word>${r.status}</span>
      <p class="verdict-note">${NOTES[r.status]}</p>
      <p class="rec-line mono"><span class="tk">hookwatch.status</span>${rec}</p>
      <ul class="recs mono">
        <li><span>Shortfalls</span><b>${r.shortfalls}</b></li>
        <li><span>Clean swaps</span><b>${r.cleanTrades}</b></li>
        <li><span>Worst gap</span><b>${(r.worstGapBps / 100).toFixed(1)}%</b></li>
      </ul>
      <div class="result-links mono">
        <a href="${ensApp(r.ensName)}" target="_blank" rel="noopener">Open in ENS ↗</a>
        <a href="${ETHERSCAN}/address/${r.hook}" target="_blank" rel="noopener">Etherscan ↗</a>
      </div>
    </div>`;
  $$(".land > *", body).forEach((el, i) => el.style.setProperty("--i", String(i)));
  const node = $(".rn.rec", out);
  if (node) {
    node.textContent = r.status;
    node.classList.add(r.status);
  }
  scramble($("[data-word]", body)!, r.status);
}

async function run(q: string) {
  const id = ++seq;
  started = true;
  let f = 0;
  const labels = pathLabels(q);
  out.innerHTML = `${renderPath(labels)}<div class="rbody"><p class="spin mono"><b>${SPIN[0]}</b> ${labels ? "resolving the name, reading the router…" : "reading ENS and the router…"}</p></div>`;
  const path = $(".rpath", out);
  if (path) requestAnimationFrame(() => path.classList.add("go"));
  const floor = reduce.matches || !labels ? 0 : (labels.length + 1) * STEP_MS + 260;
  const b = $(".spin b", out)!;
  const timer = setInterval(() => (b.textContent = SPIN[++f % SPIN.length]), 80);
  submit.disabled = true;
  try {
    const [r] = await Promise.all([lookup(q), new Promise((res) => setTimeout(res, floor))]);
    if (id !== seq) return;
    renderResult(r as Lookup);
    const url = new URL(location.href);
    url.searchParams.set("hook", q.trim());
    history.replaceState(null, "", url);
  } catch (e) {
    if (id !== seq) return;
    path?.classList.add("fail");
    $(".rbody", out)!.innerHTML = `<p class="err mono">${esc((e as Error).message || "Lookup failed.")}</p>`;
  } finally {
    clearInterval(timer);
    if (id === seq) submit.disabled = false;
  }
}

form.addEventListener("submit", (e) => {
  e.preventDefault();
  run(input.value);
});
function pick(v: string) {
  input.value = v;
  run(v);
}
$$<HTMLButtonElement>("[data-example]").forEach((chip) =>
  chip.addEventListener("click", () => {
    let v = chip.dataset.example!;
    if (v === "random") {
      const bytes = crypto.getRandomValues(new Uint8Array(20));
      v = `0x${[...bytes].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
    }
    pick(v);
  }),
);
// The page opens on a real, live result: the hook in the link, else the planted hook.
if (!started) pick(new URL(location.href).searchParams.get("hook") ?? hookEnsName(KNOWN.planted, NAMESPACE));

