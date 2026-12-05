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

function hookLabel(addr: string): string {
  const a = addr.toLowerCase();
  if (a === KNOWN.planted.toLowerCase()) return "planted hook";
  if (a === KNOWN.honest.toLowerCase()) return "0.30% fee hook";
  if (/^0x0{40}$/.test(a)) return "no-hook pool";
  return short(addr);
}

/* ── Entrance ───────────────────────────────────────────────── */
document.documentElement.classList.add("js");
$$("[data-enter]").forEach((el, i) => el.style.setProperty("--i", String(i)));
const fontsReady = Promise.race([document.fonts?.ready ?? Promise.resolve(), new Promise((r) => setTimeout(r, 900))]);
fontsReady.then(() => requestAnimationFrame(() => document.body.classList.add("ready")));

/* ── Nav ────────────────────────────────────────────────────── */
const nav = $(".nav")!;
const onScroll = () => nav.classList.toggle("scrolled", scrollY > 8);
addEventListener("scroll", onScroll, { passive: true });
onScroll();

/* Rolling digits (NumberFlow-style): only the digits that changed slide in. */
function rollText(el: HTMLElement, next: string) {
  const prev = el.dataset.v ?? "";
  el.dataset.v = next;
  if (reduce.matches || !prev) {
    el.textContent = next;
    return;
  }
  el.innerHTML = [...next]
    .map((c, i) => (c === prev[i] ? esc(c) : `<span class="roll">${esc(c)}</span>`))
    .join("");
  $$(".roll", el).forEach((s, i) =>
    s.animate(
      [
        { transform: "translateY(-55%)", opacity: 0 },
        { transform: "none", opacity: 1 },
      ],
      { duration: 280, delay: i * 30, easing: "cubic-bezier(0.23, 1, 0.32, 1)", fill: "backwards" },
    ),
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

/* ── Hero: the latest shortfall proof, live ─────────────────── */
function countUp(el: HTMLElement, to: number, digits: number, ms = 900) {
  if (reduce.matches) {
    el.textContent = to.toFixed(digits);
    return;
  }
  const t0 = performance.now();
  const step = (t: number) => {
    const p = Math.min(1, (t - t0) / ms);
    const e = 1 - Math.pow(1 - p, 4);
    el.textContent = (to * e).toFixed(digits);
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
  setTimeout(() => (el.textContent = to.toFixed(digits)), ms + 100); // rAF pauses in hidden tabs
}

const runsP = readRuns();
const proofP = readLatestProof();

(async () => {
  const gauge = $("[data-gauge]")!;
  try {
    const proof = await proofP;
    if (!proof) throw new Error("no proofs yet");
    const quoted = fmtToken(proof.quoted, 3);
    const paid = fmtToken(proof.settled, 3);
    const gap = gapPercent(proof.quoted, proof.settled);
    const digits = quoted.split(".")[1]?.length ?? 0;
    await fontsReady;
    countUp($("[data-hero-quoted]")!, Number(quoted), digits);
    $("[data-hero-gap]")!.textContent = String(Math.round(gap));
    $("[data-g-quoted]")!.textContent = `${quoted} hwETH`;
    $("[data-g-paid]")!.textContent = `${paid} hwETH`;
    gauge.style.setProperty("--gap-w", `${gap}%`);
    $("[data-g-foot]")!.textContent = `proof #${proof.proofId} · block ${nf.format(Number(proof.blockNumber))}`;
    setTimeout(() => {
      gauge.classList.add("go");
      document.body.classList.add("hl-go");
    }, reduce.matches ? 0 : 500);

    const runs = await runsP.catch(() => [] as Run[]);
    const run = runs.find((r) => !r.clean && Number(r.block) === proof.blockNumber);
    const link = $<HTMLAnchorElement>("[data-hero-proof]")!;
    if (run) {
      link.href = txUrl(run.tx);
      link.firstChild!.textContent = `Proof #${proof.proofId} on Etherscan `;
    } else link.setAttribute("aria-disabled", "true");
  } catch {
    $("[data-g-foot]")!.textContent = "could not reach Sepolia · showing nothing rather than a guess";
    $("[data-hero-proof]")!.setAttribute("aria-disabled", "true");
  }
})();

/* ── Lookup ─────────────────────────────────────────────────── */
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
  const glyphs = "ABCDEFGHJKLMNPQRSTUVWXYZ#%&*";
  const t0 = performance.now();
  const dur = 520;
  const frame = (t: number) => {
    const p = Math.min(1, (t - t0) / dur);
    const settled = Math.floor(p * text.length);
    el.textContent = [...text]
      .map((c, i) => (i < settled ? c : glyphs[(Math.random() * glyphs.length) | 0]))
      .join("");
    if (p < 1) requestAnimationFrame(frame);
    else el.textContent = text;
  };
  requestAnimationFrame(frame);
}

const NOTES: Record<string, string> = {
  flagged: "Paid less than its own quote at least once. Agents refuse it.",
  clean: "Every guarded swap paid exactly what the Quoter promised.",
  unknown: "Hook Watch has never seen a guarded swap through it. Not vouched for.",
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
  const proofRow =
    r.lastProof != null
      ? `<li><span>hookwatch.last-proof</span><span>#${r.lastProof}</span></li>`
      : `<li><span>hookwatch.last-proof</span><span>none</span></li>`;
  out.innerHTML = `
    <div class="land">
      <div class="verdict" style="--i:0">
        <span class="verdict-word ${r.status}" data-word></span>
        <p class="verdict-note">${NOTES[r.status]}</p>
      </div>
      <p class="ensname mono" style="--i:1">${r.resolvedFrom ? `${esc(r.resolvedFrom)} → ` : ""}<b>${label}</b>${rest}</p>
      <ul class="recs mono" style="--i:2">
        <li><span>hookwatch.status</span><span>${esc(r.ensStatus ?? "—")}</span></li>
        <li><span>hookwatch.clean</span><span>${r.cleanTrades}</span></li>
        <li><span>hookwatch.shortfalls</span><span>${r.shortfalls}</span></li>
        <li><span>hookwatch.worst-gap-bps</span><span>${r.worstGapBps}</span></li>
        ${proofRow}
        ${base}
      </ul>
      <div class="result-links" style="--i:3">
        <a class="link" href="${ensApp(r.ensName)}" target="_blank" rel="noopener">Open in ENS ↗</a>
        <a class="link" href="${ETHERSCAN}/address/${r.hook}" target="_blank" rel="noopener">Hook on Etherscan ↗</a>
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
$$<HTMLButtonElement>("[data-example]").forEach((chip) =>
  chip.addEventListener("click", () => {
    let v = chip.dataset.example!;
    if (v === "random") {
      const bytes = crypto.getRandomValues(new Uint8Array(20));
      v = `0x${[...bytes].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
    }
    input.value = v;
    run(v);
  }),
);
const fromUrl = new URL(location.href).searchParams.get("hook");
if (fromUrl) {
  input.value = fromUrl;
  run(fromUrl);
}

/* ── Agent story: from the router's events ──────────────────── */
(async () => {
  try {
    const [runs, proof] = await Promise.all([runsP, proofP]);
    const caught = runs.find((r) => !r.clean);
    if (!caught) return;
    const gap = gapPercent(caught.quoted, caught.settled).toFixed(1);
    const proofNote = proof && proof.blockNumber === Number(caught.block) ? `proof #${proof.proofId} · ` : "";
    $("[data-s1]")!.innerHTML = `The canary swapped through the <b>planted hook</b>. It paid <b class="bad">${gap}% less</b> than quoted.`;
    const s1 = $<HTMLAnchorElement>("[data-s1-tx]")!;
    s1.href = txUrl(caught.tx);
    s1.textContent = `${proofNote}${short(caught.tx, 10, 6)} ↗`;

    const name = hookEnsName(caught.hook, NAMESPACE);
    const s2 = $<HTMLAnchorElement>("[data-s2-link]")!;
    s2.href = ensApp(name);
    s2.textContent = `${short(name, 10, 24)} ↗`;
    lookup(caught.hook)
      .then((r) => {
        const cls = r.status === "flagged" ? "bad" : r.status === "clean" ? "ok" : "";
        $("[data-s2]")!.innerHTML = `The trader reads the hook’s ENS name. Right now it says <b class="${cls}">${r.status}</b>.`;
      })
      .catch(() => {});

    const avoided = runs.find((r) => r.kind === "no-hook" && r.block >= caught.block);
    if (avoided) {
      $("[data-s3]")!.innerHTML = `It swapped through the <b>no-hook pool</b> instead and got <b class="ok">exactly the quote</b>: ${fmtToken(avoided.settled, 4)} hwETH.`;
      const s3 = $<HTMLAnchorElement>("[data-s3-tx]")!;
      s3.href = txUrl(avoided.tx);
      s3.textContent = `${short(avoided.tx, 10, 6)} ↗`;
    }

    $("[data-runs-count]")!.textContent = `All ${runs.length} guarded swaps`;
    $("[data-runs]")!.innerHTML = runs
      .map((r) => {
        const tag = r.clean
          ? `<span class="tag ok">clean</span>`
          : `<span class="tag bad">−${gapPercent(r.quoted, r.settled).toFixed(1)}%</span>`;
        return `<li><a href="${txUrl(r.tx)}" target="_blank" rel="noopener">${short(r.tx, 10, 6)} ↗<span class="run-what">${hookLabel(r.hook)} · block ${nf.format(Number(r.block))}</span></a>${tag}</li>`;
      })
      .join("");
  } catch {
    $("[data-runs-count]")!.textContent = "Could not read the router’s events right now";
  }
})();

/* ── Base: dithered split, drawn once when seen ─────────────── */
const BAYER = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];
function drawDither(canvas: HTMLCanvasElement, scan: BaseScan) {
  const ctx = canvas.getContext("2d")!;
  const css = getComputedStyle(document.documentElement);
  const green = css.getPropertyValue("--green").trim();
  const ink3 = css.getPropertyValue("--ink-3").trim();
  const red = css.getPropertyValue("--red").trim();
  const W = canvas.width;
  const H = canvas.height;
  const { clean, unknown, shortfall, hooks } = scan.pool;
  const cut1 = Math.round((W * shortfall) / hooks);
  const cut2 = cut1 + Math.round((W * clean) / hooks);
  const paint = (upto: number) => {
    ctx.clearRect(0, 0, W, H);
    for (let x = 0; x < upto; x++) {
      const zone = x < cut1 ? 0 : x < cut2 ? 1 : 2;
      const density = zone === 2 ? 0.28 : 0.82;
      ctx.fillStyle = zone === 0 ? red : zone === 1 ? green : ink3;
      for (let y = 0; y < H; y++) if (BAYER[y % 4]![x % 4]! / 16 < density) ctx.fillRect(x, y, 1, 1);
    }
    void unknown;
  };
  if (reduce.matches) return paint(W);
  const t0 = performance.now();
  const step = (t: number) => {
    const p = Math.min(1, (t - t0) / 900);
    paint(Math.round(W * (1 - Math.pow(1 - p, 3))));
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

readBaseScan()
  .then((scan) => {
    $("[data-base-short]")!.textContent = String(scan.pool.shortfall);
    $("[data-base-hooks]")!.textContent = String(scan.pool.hooks);
    $("[data-base-clean]")!.textContent = String(scan.pool.clean);
    $("[data-base-unknown]")!.textContent = String(scan.pool.unknown);
    $("[data-base-swaps]")!.textContent = nf.format(scan.pool.swaps);
    const canvas = $<HTMLCanvasElement>("[data-dither]")!;
    new IntersectionObserver((entries, obs) => {
      if (entries.some((e) => e.isIntersecting)) {
        obs.disconnect();
        drawDither(canvas, scan);
      }
    }, { threshold: 0.4 }).observe(canvas);
  })
  .catch(() => {});

/* ── Scroll reveal: once per element ────────────────────────── */
$$("section").forEach((sec) => $$("[data-reveal]", sec).forEach((el, i) => el.style.setProperty("--i", String(i))));
const io = new IntersectionObserver(
  (entries) =>
    entries.forEach((e) => {
      if (e.isIntersecting) {
        e.target.classList.add("in");
        io.unobserve(e.target);
      }
    }),
  { rootMargin: "0px 0px -10% 0px", threshold: 0.1 },
);
$$("[data-reveal]").forEach((el) => io.observe(el));

/* ── Copy ───────────────────────────────────────────────────── */
const copyBtn = $<HTMLButtonElement>("[data-copy]")!;
copyBtn.addEventListener("click", async () => {
  const text = $("[data-code]")!.textContent ?? "";
  try {
    await navigator.clipboard.writeText(text);
    copyBtn.textContent = "Copied";
  } catch {
    copyBtn.textContent = "Select and copy";
  }
  setTimeout(() => (copyBtn.textContent = "Copy"), 1600);
});
