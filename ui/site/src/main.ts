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
  readProof,
  readRuns,
  readText,
  short,
  type Lookup,
  type Run,
} from "./chain.ts";
import { hookEnsName } from "../../../sdk/src/ens.ts";
import Lenis from "lenis";
import { mountRadar, type SepoliaBlip } from "./radar.ts";
import { mountStory } from "./story.ts";
import { mountChat } from "./chat.ts";
import { mountAsk } from "./ask.ts";
import { mountField } from "./field.ts";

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
// Load sequence ends under 1.2 s: fonts get at most 350 ms, then words and blocks rise.
const fontsReady = Promise.race([document.fonts?.ready ?? Promise.resolve(), new Promise((r) => setTimeout(r, 350))]);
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
const footHead = $("[data-foot-head]")!;
async function tickHead() {
  try {
    const head = `#${nf.format(Number(await readHead()))}`;
    rollText(headEl, head);
    footHead.textContent = head;
    live.classList.add("on");
    live.classList.remove("off");
  } catch {
    if (!headEl.dataset.v) headEl.textContent = "offline";
    live.classList.add("off");
  }
}
tickHead();
setInterval(() => document.visibilityState === "visible" && tickHead(), 12_000);

/* ── Helper: run once when visible ── */
function whenSeen(el: Element, fn: () => void, threshold = 0.35) {
  new IntersectionObserver((entries, obs) => {
    if (entries.some((e) => e.isIntersecting)) {
      obs.disconnect();
      fn();
    }
  }, { threshold }).observe(el);
}

const runsP = readRuns();
const fine = matchMedia("(hover: hover) and (pointer: fine)");

/* ── Hero radar: live Sepolia hooks + the Base replay ring ── */
const radar = mountRadar($(".radar")!, { onLookup: (name) => lookupFromElsewhere(name) });
readBaseScan()
  .then((scan) => {
    radar.setBase(scan.hooks);
    $("[data-leg-base]")!.textContent = String(scan.pool.hooks);
    $("[data-leg-base-short]")!.textContent = String(scan.pool.shortfall);
  })
  .catch(() => {});
runsP
  .then((runs) => {
    const by = new Map<string, SepoliaBlip>();
    for (const r of runs) {
      if (r.kind === "no-hook") continue;
      const b = by.get(r.hook) ?? {
        hook: r.hook,
        ensName: hookEnsName(r.hook, NAMESPACE),
        status: "clean" as SepoliaBlip["status"],
        shortfalls: 0,
        clean: 0,
        worstGap: 0,
      };
      if (r.clean) b.clean++;
      else {
        b.shortfalls++;
        b.status = "flagged";
        b.worstGap = Math.max(b.worstGap, gapPercent(r.quoted, r.settled));
      }
      by.set(r.hook, b);
    }
    const list = [...by.values()];
    radar.setSepolia(list);
    const hooked = runs.filter((r) => r.kind !== "no-hook");
    $("[data-f-swaps]")!.textContent = String(hooked.length);
    $("[data-f-proofs]")!.textContent = String(hooked.filter((r) => !r.clean).length);
    $("[data-f-hooks]")!.textContent = String(list.length);
    $("[data-leg-flagged]")!.textContent = String(list.filter((b) => b.status === "flagged").length);
    $("[data-leg-clean]")!.textContent = String(list.filter((b) => b.status === "clean").length);
  })
  .catch(() => $(".leg-src")!.textContent = "Sepolia unreachable");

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
// The console opens on a real, live result — run when it is on screen, so the path is seen.
whenSeen($("#console")!, () => {
  if (!started) pick(new URL(location.href).searchParams.get("hook") ?? hookEnsName(KNOWN.planted, NAMESPACE));
}, 0.3);

let scrollToEl: (el: HTMLElement) => void = (el) => el.scrollIntoView({ behavior: reduce.matches ? "auto" : "smooth" });
function lookupFromElsewhere(name: string) {
  scrollToEl($("#lookup")!);
  pick(name);
}

/* ── Swap story: proof #4, the same proof the AI replay shows ── */
const STORY_PROOF = 4;
const story = mountStory($(".story")!, reduce.matches);
(async () => {
  try {
    const [proof, runs] = await Promise.all([readProof(STORY_PROOF), runsP.catch(() => [] as Run[])]);
    const tx = runs.find((r) => !r.clean && Number(r.block) === proof.blockNumber);
    const [inSym, outSym] = proof.zeroForOne ? ["hwETH", "hwUSD"] : ["hwUSD", "hwETH"];
    story.fill({
      amountIn: `${String(Number(fmtToken(proof.amountIn, 3)))} ${inSym}`,
      hookShort: short(proof.hook, 6, 4),
      quoted: `${fmtToken(proof.quoted, 3)} ${outSym}`,
      paid: `${fmtToken(proof.settled, 3)} ${outSym}`,
      paidRatio: Number((proof.settled * 10_000n) / proof.quoted) / 10_000,
      gapPct: gapPercent(proof.quoted, proof.settled),
      proofId: proof.proofId,
      block: proof.blockNumber,
      txUrl: tx ? txUrl(tx.tx) : null,
      txShort: tx ? short(tx.tx, 6, 4) : null,
    });
  } catch {
    /* leave the dashes: showing nothing beats showing a guess */
  }
})();

/* ── ENS screen: re-read the records live when the tree comes into view ── */
const tree = $("[data-tree]");
if (tree) {
  whenSeen(tree, async () => {
    tree.classList.add("seen");
    const reads: [string, string, string][] = [
      ["endpoint", "hookwatch.eth", "agent-endpoint"],
      ["status", hookEnsName(KNOWN.planted, NAMESPACE), "hookwatch.status"],
    ];
    await Promise.all(
      reads.map(async ([id, name, key]) => {
        const el = $(`[data-live="${id}"]`, tree)!;
        el.classList.add("resolving");
        const v = await readText(name, key);
        el.classList.remove("resolving");
        if (v) {
          scramble(el, v);
          el.classList.add("live");
          if (id === "status") el.classList.toggle("clean", v === "clean");
        }
      }),
    );
  }, 0.3);
}
whenSeen($("[data-foot-word]")!, () => $("[data-foot-word]")!.classList.add("seen"), 0.4);

/* ── Live field behind every screen ── */
mountField(reduce.matches);

/* ── AI replay ── */
{
  const chatRoot = $("[data-chat]")!;
  mountAsk(chatRoot, mountChat(chatRoot, reduce.matches), reduce.matches);
}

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
    const label = $(".cp-t", btn)!;
    clearTimeout(Number(btn.dataset.t));
    try {
      await navigator.clipboard.writeText(src.textContent ?? "");
      btn.classList.add("ok");
      label.textContent = "Copied";
    } catch {
      label.textContent = "Select it";
    }
    btn.dataset.t = String(
      setTimeout(() => {
        btn.classList.remove("ok");
        label.textContent = "Copy";
      }, 1600),
    );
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

/* ── Magnetic primary buttons and a cursor-follow glow on panels (fine pointers only) ── */
if (fine.matches && !reduce.matches) {
  for (const el of $$("[data-magnet]")) {
    el.addEventListener("pointermove", (e) => {
      const r = el.getBoundingClientRect();
      const dx = (e.clientX - (r.left + r.width / 2)) / (r.width / 2);
      const dy = (e.clientY - (r.top + r.height / 2)) / (r.height / 2);
      el.style.translate = `${(dx * 6).toFixed(1)}px ${(dy * 4).toFixed(1)}px`;
    });
    el.addEventListener("pointerleave", () => (el.style.translate = ""));
  }
  for (const el of $$("[data-glow]")) {
    const glow = document.createElement("span");
    glow.className = "glow";
    glow.setAttribute("aria-hidden", "true");
    el.prepend(glow);
    let raf = 0;
    let gx = 0;
    let gy = 0;
    el.addEventListener("pointermove", (e) => {
      const r = el.getBoundingClientRect();
      gx = e.clientX - r.left;
      gy = e.clientY - r.top;
      raf ||= requestAnimationFrame(() => {
        raf = 0;
        glow.style.transform = `translate(${gx.toFixed(0)}px, ${gy.toFixed(0)}px)`;
      });
    });
  }
}

/* ── Smooth scroll (Lenis), the hero → lookup curtain, the story scrub. Reduced motion keeps native scroll. ── */
if (!reduce.matches) {
  const lenis = new Lenis({ duration: 1.15, autoRaf: true, anchors: true });
  scrollToEl = (el) => lenis.scrollTo(el);
  const hero = $(".hero")!;
  const inner = $(".hero > .wrap")!;
  let heroH = 0;
  const measure = () => {
    heroH = hero.offsetHeight;
    hero.style.setProperty("--stick", `${Math.min(0, innerHeight - heroH)}px`);
    story.measure();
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
    radar.setCovered(p >= 1);
  };
  lenis.on("scroll", ({ scroll }: { scroll: number }) => {
    paint(scroll);
    story.onScroll();
  });
  paint(scrollY);
}
