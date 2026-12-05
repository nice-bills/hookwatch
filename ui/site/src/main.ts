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
  type BaseScan,
  type Lookup,
  type Run,
} from "./chain.ts";
import { hookEnsName } from "../../../sdk/src/ens.ts";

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
const ZERO = /^0x0{40}$/i;

function hookLabel(addr: string): string {
  const a = addr.toLowerCase();
  if (a === KNOWN.planted.toLowerCase()) return "planted hook";
  if (a === KNOWN.honest.toLowerCase()) return "honest hook";
  if (ZERO.test(a)) return "no-hook pool";
  return short(addr);
}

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

/* ── Rolling digits for the block number: only changed digits slide in ── */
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
    const head = await readHead();
    rollText(headEl, `#${nf.format(Number(head))}`);
    live.classList.add("on");
    live.classList.remove("off");
  } catch {
    if (!headEl.dataset.v) headEl.textContent = "offline";
    live.classList.add("off");
  }
}
tickHead();
setInterval(() => document.visibilityState === "visible" && tickHead(), 12_000);

/* ── Count-up for the stats band, started when it scrolls into view ── */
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

/* ── Proof card + hero link + stats ── */
(async () => {
  const gauge = $("[data-gauge]")!;
  const foot = $<HTMLAnchorElement>("[data-g-foot]")!;
  try {
    const proof = await proofP;
    if (!proof) throw new Error("no proofs yet");
    const gap = gapPercent(proof.quoted, proof.settled);
    $("[data-g-quoted]")!.textContent = `${fmtToken(proof.quoted, 3)} hwETH`;
    $("[data-g-paid]")!.textContent = `${fmtToken(proof.settled, 3)} hwETH`;
    gauge.style.setProperty("--gap-w", `${gap}%`);
    foot.textContent = `proof #${proof.proofId} · block ${nf.format(proof.blockNumber)} · ${gap.toFixed(1)}% short`;
    whenSeen(gauge, () => gauge.classList.add("go"));

    const runs = await runsP.catch(() => [] as Run[]);
    const run = runs.find((r) => !r.clean && Number(r.block) === proof.blockNumber);
    if (run) {
      foot.href = txUrl(run.tx);
      foot.textContent += " ↗";
      $<HTMLAnchorElement>("[data-hero-proof]")!.href = txUrl(run.tx);
    }

    const band = $(".stats")!;
    const worst = runs.reduce((m, r) => Math.max(m, r.clean ? 0 : gapPercent(r.quoted, r.settled)), 0);
    const proofs = proof.proofId + 1;
    whenSeen(band, () => {
      countUp($("[data-stat=swaps]")!, runs.length, (n) => String(Math.round(n)));
      countUp($("[data-stat=proofs]")!, proofs, (n) => String(Math.round(n)));
      countUp($("[data-stat=gap]")!, worst, (n) => `${n.toFixed(1)}%`);
    });
  } catch {
    foot.textContent = "could not reach Sepolia · showing nothing rather than a guess";
    $$("[data-stat]").forEach((el) => (el.textContent = "—"));
  }
})();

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
  flagged: "Paid less than its own quote at least once. Agents refuse it.",
  clean: "Every guarded swap paid exactly what the Quoter promised.",
  unknown: "Never seen in a guarded swap. Not vouched for.",
};

async function baseRow(hook: string): Promise<string> {
  try {
    const scan = await readBaseScan();
    const hit = scan.hooks.find((h) => h.hook === hook.toLowerCase());
    if (!hit) return "";
    const word = hit.pool === "shortfall" ? "shortfall" : hit.pool === "clean" ? "clean" : "could not check";
    return `<li><span>base replay</span><span>pool ${word} · ${hit.swaps} swaps</span></li>`;
  } catch {
    return "";
  }
}

function renderResult(r: Lookup, base: string) {
  const label = r.ensName.slice(0, 40);
  const rest = r.ensName.slice(40);
  out.innerHTML = `
    <div class="land">
      <div class="verdict">
        <span class="verdict-word ${r.status}" data-word>${r.status}</span>
        <p class="verdict-note">${NOTES[r.status]}</p>
      </div>
      <p class="ensname mono">${r.resolvedFrom ? `${esc(r.resolvedFrom)} → ` : ""}<b>${label}</b>${rest}</p>
      <ul class="recs mono">
        <li><span>hookwatch.status</span><span>${esc(r.ensStatus ?? "—")}</span></li>
        <li><span>hookwatch.clean</span><span>${r.cleanTrades}</span></li>
        <li><span>hookwatch.shortfalls</span><span>${r.shortfalls}</span></li>
        <li><span>hookwatch.worst-gap-bps</span><span>${r.worstGapBps}</span></li>
        <li><span>hookwatch.last-proof</span><span>${r.lastProof != null ? `#${r.lastProof}` : "none"}</span></li>
        ${base}
      </ul>
      <div class="result-links mono">
        <a href="${ensApp(r.ensName)}" target="_blank" rel="noopener">Open in ENS ↗</a>
        <a href="${ETHERSCAN}/address/${r.hook}" target="_blank" rel="noopener">Hook on Etherscan ↗</a>
      </div>
    </div>`;
  $$(".land > *", out).forEach((el, i) => el.style.setProperty("--i", String(i)));
  scramble($("[data-word]", out)!, r.status);
  $$<HTMLButtonElement>(".seen button").forEach((b) =>
    b.setAttribute("aria-current", String(b.dataset.hook?.toLowerCase() === r.hook.toLowerCase())),
  );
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
    const base = await baseRow(r.hook);
    if (id !== seq) return;
    renderResult(r, base);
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
const fromUrl = new URL(location.href).searchParams.get("hook");
pick(fromUrl ?? hookEnsName(KNOWN.planted, NAMESPACE)); // the console opens on a real, live result

/* ── Hooks seen (sidebar), activity, agent steps, ENS + CLI cards ── */
(async () => {
  try {
    const runs = await runsP;
    const hooks = [...new Set(runs.map((r) => r.hook).filter((h) => !ZERO.test(h)))];
    const seen = $("[data-seen]")!;
    seen.innerHTML = hooks
      .map(
        (h) =>
          `<li><button type="button" data-hook="${h}" aria-current="false"><i data-dot></i><span>${short(h, 6, 4)}</span><small>${hookLabel(h)}</small></button></li>`,
      )
      .join("");
    $$<HTMLButtonElement>("button", seen).forEach((b) => {
      b.addEventListener("click", () => pick(b.dataset.hook!));
      lookup(b.dataset.hook!)
        .then((r) => $("[data-dot]", b)!.classList.add(r.status))
        .catch(() => {});
    });

    $("[data-runs]")!.innerHTML = runs
      .slice(0, 6)
      .map((r) => {
        const tag = r.clean
          ? `<span class="tag ok">exact</span>`
          : `<span class="tag bad">−${gapPercent(r.quoted, r.settled).toFixed(1)}%</span>`;
        return `<li><a href="${txUrl(r.tx)}" target="_blank" rel="noopener"><span>${short(r.tx, 8, 4)} ↗</span>${tag}<span class="what">${hookLabel(r.hook)} · #${nf.format(Number(r.block))}</span></a></li>`;
      })
      .join("");

    const caught = runs.find((r) => !r.clean);
    if (!caught) return;
    $("[data-s1]")!.innerHTML = `canary paid <b class="bad">${gapPercent(caught.quoted, caught.settled).toFixed(1)}% less</b>`;
    const s1 = $<HTMLAnchorElement>("[data-s1-tx]")!;
    s1.href = txUrl(caught.tx);
    s1.textContent = `${short(caught.tx, 10, 6)} ↗`;

    const name = hookEnsName(caught.hook, NAMESPACE);
    const s2 = $<HTMLAnchorElement>("[data-s2-link]")!;
    s2.href = ensApp(name);
    s2.textContent = `${short(name, 8, 22)} ↗`;

    const avoided = runs.find((r) => r.kind === "no-hook" && r.block >= caught.block);
    if (avoided) {
      $("[data-s3]")!.innerHTML = `trader got <b class="ok">exactly the quote</b>`;
      const s3 = $<HTMLAnchorElement>("[data-s3-tx]")!;
      s3.href = txUrl(avoided.tx);
      s3.textContent = `${short(avoided.tx, 10, 6)} ↗`;
    }

    const r = await lookup(caught.hook);
    $("[data-s2]")!.innerHTML = `trader read <b class="${r.status === "flagged" ? "bad" : "ok"}">${r.status}</b>`;
    const mini = $$("[data-mini-recs] b");
    mini[0]!.textContent = r.ensStatus ?? r.status;
    mini[0]!.className = r.status;
    mini[1]!.textContent = String(r.shortfalls);
    mini[2]!.textContent = String(r.worstGapBps);
    const cli = (k: string, v: string) => ($(`[data-cli=${k}]`)!.textContent = v);
    cli("status", r.status);
    cli("shortfalls", String(r.shortfalls));
    cli("gap", `${r.worstGapBps} bps`);
    cli("proof", r.lastProof != null ? `#${r.lastProof}` : "none");
  } catch {
    $("[data-runs]")!.innerHTML = `<li class="err">Could not read the router’s events right now.</li>`;
  }
})();

/* ── Base: Bayer-dithered split, drawn left to right when seen ── */
const BAYER = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];
function drawDither(canvas: HTMLCanvasElement, scan: BaseScan) {
  const ctx = canvas.getContext("2d")!;
  const W = canvas.width;
  const H = canvas.height;
  const { clean, shortfall, hooks } = scan.pool;
  const cut1 = Math.round((W * shortfall) / hooks);
  const cut2 = cut1 + Math.round((W * clean) / hooks);
  const paint = (upto: number) => {
    ctx.clearRect(0, 0, W, H);
    for (let x = 0; x < upto; x++) {
      const zone = x < cut1 ? 0 : x < cut2 ? 1 : 2;
      const density = zone === 2 ? 0.25 : 0.85;
      ctx.fillStyle = zone === 0 ? "#ff5a4f" : zone === 1 ? "#a3ff4f" : "rgba(255,255,255,0.55)";
      for (let y = 0; y < H; y++) if (BAYER[y % 4]![x % 4]! / 16 < density) ctx.fillRect(x, y, 1, 1);
    }
  };
  if (reduce.matches) return paint(W);
  const t0 = performance.now();
  const step = (t: number) => {
    const p = Math.min(1, (t - t0) / 900);
    paint(Math.round(W * (1 - Math.pow(1 - p, 3))));
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
  setTimeout(() => paint(W), 1100);
}

readBaseScan()
  .then((scan) => {
    $("[data-base-short]")!.textContent = String(scan.pool.shortfall);
    $("[data-base-hooks]")!.textContent = String(scan.pool.hooks);
    $("[data-base-clean]")!.textContent = String(scan.pool.clean);
    $("[data-base-unknown]")!.textContent = String(scan.pool.unknown);
    $("[data-base-swaps]")!.textContent = nf.format(scan.pool.swaps);
    const canvas = $<HTMLCanvasElement>("[data-dither]")!;
    whenSeen(canvas, () => drawDither(canvas, scan), 0.4);
  })
  .catch(() => {});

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

/* ── Code tabs with a sliding indicator ── */
const tabs = $$<HTMLButtonElement>("[role=tab]");
const ind = $(".tab-ind")!;
function moveInd(t: HTMLElement) {
  ind.style.setProperty("--x", `${t.offsetLeft}px`);
  ind.style.setProperty("--w", `${t.offsetWidth}px`);
}
function select(t: HTMLButtonElement, focus = false) {
  tabs.forEach((x) => {
    const on = x === t;
    x.setAttribute("aria-selected", String(on));
    x.tabIndex = on ? 0 : -1;
    $(`#${x.getAttribute("aria-controls")}`)!.hidden = !on;
  });
  moveInd(t);
  if (focus) t.focus();
}
tabs.forEach((t, i) => {
  t.addEventListener("click", () => select(t));
  t.addEventListener("keydown", (e) => {
    const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (d) select(tabs[(i + d + tabs.length) % tabs.length]!, true);
  });
});
fontsReady.then(() => moveInd(tabs.find((t) => t.getAttribute("aria-selected") === "true")!));
addEventListener("resize", () => moveInd(tabs.find((t) => t.getAttribute("aria-selected") === "true")!));

/* ── Copy the visible snippet ── */
const copyBtn = $<HTMLButtonElement>("[data-copy]")!;
copyBtn.addEventListener("click", async () => {
  const panel = $$("[role=tabpanel]").find((p) => !p.hidden)!;
  try {
    await navigator.clipboard.writeText(panel.textContent ?? "");
    copyBtn.textContent = "Copied";
  } catch {
    copyBtn.textContent = "Select and copy";
  }
  setTimeout(() => (copyBtn.textContent = "Copy"), 1600);
});
