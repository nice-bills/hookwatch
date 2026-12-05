import "./shim.ts";
import {
  ETHERSCAN,
  KNOWN,
  NAMESPACE,
  fmtToken,
  gapPercent,
  lookup,
  readBaseScan,
  readHead,
  readLatestProof,
  readRuns,
  short,
  type Lookup,
  type Run,
} from "./chain.ts";
import { hookEnsName } from "../../../sdk/src/ens.ts";
import Lenis from "lenis";

const $ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) =>
  root.querySelector(sel) as T | null;
const $$ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) =>
  [...root.querySelectorAll(sel)] as T[];
const reduce = matchMedia("(prefers-reduced-motion: reduce)");
const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const txUrl = (h: string) => `${ETHERSCAN}/tx/${h}`;
const ensApp = (name: string) => `https://sepolia.app.ens.domains/${name}`;
const nf = new Intl.NumberFormat("en-US");

/* ── Entrance: headline word by word, then lede, actions, console ── */
document.documentElement.classList.add("js");
{
  let i = 0;
  for (const part of $$(".mega > span")) {
    const words = (part.textContent ?? "").trim().split(/\s+/);
    part.innerHTML = words.map((w) => `<span class="w"><span class="wi" style="--i:${i++}">${esc(w)}</span></span>`).join(" ");
  }
}
$$("[data-enter]").forEach((el, i) => el.style.setProperty("--i", String(i)));
const fontsReady = Promise.race([document.fonts?.ready ?? Promise.resolve(), new Promise((r) => setTimeout(r, 900))]);
fontsReady.then(() => requestAnimationFrame(() => document.body.classList.add("ready")));

/* ── Live block number: only the digits that changed roll in ── */
function rollText(el: HTMLElement, next: string) {
  const prev = el.dataset.v ?? "";
  el.dataset.v = next;
  if (reduce.matches || !prev) {
    el.textContent = next;
    return;
  }
  el.innerHTML = [...next].map((c, i) => (c === prev[i] ? esc(c) : `<span class="roll">${esc(c)}</span>`)).join("");
  $$(".roll", el).forEach((s, i) =>
    s.animate([{ transform: "translateY(-55%)", opacity: 0 }, { transform: "none", opacity: 1 }], {
      duration: 280,
      delay: i * 30,
      easing: "cubic-bezier(0.23, 1, 0.32, 1)",
      fill: "backwards",
    }),
  );
}
const live = $(".live")!;
const headEl = $("[data-head]")!;
async function tickHead() {
  try {
    rollText(headEl, `#${nf.format(Number(await readHead()))}`);
    live.classList.add("on");
    live.classList.remove("off");
  } catch {
    if (!headEl.dataset.v) headEl.textContent = "offline";
    live.classList.add("off");
  }
}
tickHead();
setInterval(() => document.visibilityState === "visible" && tickHead(), 12_000);

/* ── Helpers: count-up and run-once-when-visible ── */
function countUp(el: HTMLElement, to: number, fmt: (n: number) => string, ms = 1100) {
  if (reduce.matches) {
    el.textContent = fmt(to);
    return;
  }
  const t0 = performance.now();
  const step = (t: number) => {
    const p = Math.min(1, (t - t0) / ms);
    el.textContent = fmt(to * (1 - Math.pow(1 - p, 4)));
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
  setTimeout(() => (el.textContent = fmt(to)), ms + 120); // rAF pauses in hidden tabs
}
function whenSeen(el: Element, fn: () => void, threshold = 0.35) {
  new IntersectionObserver((entries, obs) => {
    if (entries.some((e) => e.isIntersecting)) {
      obs.disconnect();
      fn();
    }
  }, { threshold }).observe(el);
}

const runsP = readRuns();
const proofP = readLatestProof();

/* ── Latest proof: gauge card, hero link, stats ── */
(async () => {
  try {
    const proof = await proofP;
    if (!proof) throw new Error("no proofs yet");
    const gauge = $("[data-gauge]")!;
    $("[data-g-quoted]")!.textContent = `${fmtToken(proof.quoted, 3)} hwETH`;
    $("[data-g-paid]")!.textContent = `${fmtToken(proof.settled, 3)} hwETH`;
    gauge.style.setProperty("--gap-w", `${gapPercent(proof.quoted, proof.settled)}%`);
    whenSeen(gauge, () => gauge.classList.add("go"));

    const runs = await runsP.catch(() => [] as Run[]);
    const run = runs.find((r) => !r.clean && Number(r.block) === proof.blockNumber);
    const pl = $<HTMLAnchorElement>("[data-proof-tx]")!;
    if (run) {
      pl.href = txUrl(run.tx);
      pl.textContent = `Proof #${proof.proofId} on Etherscan ↗`;
    } else pl.textContent = `Proof #${proof.proofId}`;

    const worst = runs.reduce((m, r) => Math.max(m, r.clean ? 0 : gapPercent(r.quoted, r.settled)), 0);
    whenSeen($(".stats")!, () => {
      countUp($("[data-stat=proofs]")!, proof.proofId + 1, (n) => String(Math.round(n)));
      countUp($("[data-stat=gap]")!, worst, (n) => `${n.toFixed(1)}%`);
    });
  } catch {
    /* leave the dashes: showing nothing beats showing a guess */
  }
})();

readBaseScan()
  .then((scan) => {
    const el = $("[data-stat=base]")!;
    whenSeen($(".stats")!, () => (el.textContent = `${scan.pool.shortfall}/${scan.pool.hooks}`));
  })
  .catch(() => {});

/* ── Lookup ── */
const form = $<HTMLFormElement>("[data-lookup-form]")!;
const input = $<HTMLInputElement>("#q")!;
const out = $("[data-result]")!;
const submit = $<HTMLButtonElement>("button[type=submit]", form)!;
const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]; // cli-spinners "dots"
let seq = 0;

function scramble(el: HTMLElement, text: string) {
  if (reduce.matches) {
    el.textContent = text;
    return;
  }
  const glyphs = "ABCDEFGHJKLMNPQRSTUVWXYZ#%&*/";
  const t0 = performance.now();
  const dur = 560;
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

function renderResult(r: Lookup) {
  out.innerHTML = `
    <div class="land">
      <span class="verdict-word ${r.status}" data-word>${r.status}</span>
      <p class="verdict-note">${NOTES[r.status]}</p>
      <p class="ensname mono">${r.resolvedFrom ? `${esc(r.resolvedFrom)} → ` : ""}${esc(r.ensName)}</p>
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
  $$(".land > *", out).forEach((el, i) => el.style.setProperty("--i", String(i)));
  scramble($("[data-word]", out)!, r.status);
}

async function run(q: string) {
  const id = ++seq;
  let f = 0;
  out.innerHTML = `<p class="spin mono"><b>${SPIN[0]}</b> reading ENS and the router…</p>`;
  const b = $("b", out)!;
  const timer = setInterval(() => (b.textContent = SPIN[++f % SPIN.length]), 80);
  submit.disabled = true;
  try {
    const r = await lookup(q);
    if (id !== seq) return;
    renderResult(r);
    const url = new URL(location.href);
    url.searchParams.set("hook", q.trim());
    history.replaceState(null, "", url);
  } catch (e) {
    if (id !== seq) return;
    out.innerHTML = `<p class="err mono">${esc((e as Error).message || "Lookup failed.")}</p>`;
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
// The console opens on a real, live result.
pick(new URL(location.href).searchParams.get("hook") ?? hookEnsName(KNOWN.planted, NAMESPACE));

/* ── Cards: the hook's ENS name and the agent's clean-pool swap ── */
(async () => {
  try {
    const runs = await runsP;
    const caught = runs.find((r) => !r.clean);
    if (!caught) return;
    $("[data-mini-name]")!.textContent = hookEnsName(caught.hook, NAMESPACE);
    const avoided = runs.find((r) => r.kind === "no-hook" && r.block >= caught.block);
    const a = $<HTMLAnchorElement>("[data-agent-tx]")!;
    if (avoided) {
      a.href = txUrl(avoided.tx);
      a.textContent = `See the swap ${short(avoided.tx, 6, 4)} ↗`;
    } else a.textContent = "No clean-pool swap yet";
    const r = await lookup(caught.hook);
    const st = $("[data-mini-status]")!;
    st.textContent = r.status;
    st.classList.add(r.status);
  } catch {
    $("[data-agent-tx]")!.textContent = "Could not reach Sepolia";
  }
})();

/* ── Scroll reveal: once per element, staggered within its section ── */
$$("section").forEach((sec) => $$("[data-reveal]", sec).forEach((el, i) => el.style.setProperty("--i", String(i))));
const io = new IntersectionObserver(
  (entries) =>
    entries.forEach((e) => {
      if (!e.isIntersecting) return;
      const el = e.target as HTMLElement;
      el.classList.add("in");
      io.unobserve(el);
      setTimeout(() => el.classList.add("done"), 1200);
    }),
  { rootMargin: "0px 0px -8% 0px", threshold: 0.12 },
);
$$("[data-reveal]").forEach((el) => io.observe(el));

/* ── Copy buttons: copy the snippet that sits next to the button ── */
$$<HTMLButtonElement>("[data-copy]").forEach((btn) =>
  btn.addEventListener("click", async () => {
    const src = btn.parentElement!.querySelector("[data-src], [data-code]")!;
    try {
      await navigator.clipboard.writeText(src.textContent ?? "");
      btn.textContent = "Copied";
    } catch {
      btn.textContent = "Select it";
    }
    setTimeout(() => (btn.textContent = "Copy"), 1600);
  }),
);

/* ── AI client tabs (arrow keys move between them) ── */
const clients = $$<HTMLButtonElement>(".client");
function selectClient(t: HTMLButtonElement, focus = false) {
  clients.forEach((x) => {
    const on = x === t;
    x.setAttribute("aria-selected", String(on));
    x.tabIndex = on ? 0 : -1;
    $(`#${x.getAttribute("aria-controls")}`)!.hidden = !on;
  });
  if (focus) t.focus();
}
clients.forEach((t, i) => {
  t.addEventListener("click", () => selectClient(t));
  t.addEventListener("keydown", (e) => {
    const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (d) selectClient(clients[(i + d + clients.length) % clients.length]!, true);
  });
});

/* ── Smooth scroll (Lenis) and the hero → lookup curtain. Reduced motion keeps native scroll. ── */
if (!reduce.matches) {
  const lenis = new Lenis({ duration: 1.15, autoRaf: true, anchors: true });
  const hero = $(".hero")!;
  const inner = $(".hero > .wrap")!;
  let heroH = 0;
  const measure = () => {
    heroH = hero.offsetHeight;
    hero.style.setProperty("--stick", `${Math.min(0, innerHeight - heroH)}px`);
  };
  measure();
  addEventListener("resize", measure);
  fontsReady.then(measure);
  const paint = (y: number) => {
    // 0 while the hero is fully in view, 1 once the next screen has covered it.
    const start = Math.max(0, heroH - innerHeight);
    const p = Math.min(1, Math.max(0, (y - start) / innerHeight));
    inner.style.transform = p ? `translateY(${(-p * 48).toFixed(1)}px) scale(${(1 - p * 0.05).toFixed(4)})` : "";
    inner.style.opacity = p ? String(1 - p * 0.75) : "";
  };
  lenis.on("scroll", ({ scroll }: { scroll: number }) => paint(scroll));
  paint(scrollY);
}
