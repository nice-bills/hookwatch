// Hero radar. Every hook Hook Radar has seen is a blip: the Sepolia hooks from the router's
// GuardedSwap events (live), and the Base hooks from the bundled pool-level replay (faint ring).
// All motion is CSS on transform/opacity so it runs on the compositor: the sweep rotates, and
// each Sepolia blip's ping is a keyframe animation phase-locked to the sweep with a delay.
import type { Address } from "viem";

export const SWEEP_MS = 4800;

export type SepoliaBlip = {
  hook: Address;
  ensName: string;
  status: "flagged" | "clean";
  shortfalls: number;
  clean: number;
  worstGap: number; // percent
};
export type BaseDot = { hook: string; pool: string };

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Deterministic place on the scope from the address bytes: angle in degrees, radius 0..1. */
function place(addr: string, rMin: number, rSpan: number) {
  const h = addr.toLowerCase().replace(/^0x/, "");
  const a = parseInt(h.slice(0, 6), 16) / 0xffffff;
  const b = parseInt(h.slice(-6), 16) / 0xffffff;
  return { deg: a * 360, r: rMin + b * rSpan };
}
const xy = (deg: number, r: number) => {
  const t = ((deg - 90) * Math.PI) / 180; // 0deg = top, clockwise, like the conic sweep
  return { x: 50 + Math.cos(t) * r * 50, y: 50 + Math.sin(t) * r * 50 };
};

export function mountRadar(root: HTMLElement, opts: { onLookup: (hook: string) => void }) {
  const scope = root.querySelector<HTMLElement>("[data-scope]")!;
  const sweep = root.querySelector<HTMLElement>("[data-sweep]")!;
  const blipsEl = root.querySelector<HTMLElement>("[data-blips]")!;
  const card = root.querySelector<HTMLElement>("[data-blip-card]")!;
  const dotsG = root.querySelector<SVGGElement>("[data-base-dots]")!;
  const blips = new Map<string, SepoliaBlip>();
  let pinned: HTMLElement | null = null;

  /** ms until the sweep reaches `deg`, from the sweep animation's own clock. */
  function phaseDelay(deg: number) {
    const anim = sweep.getAnimations()[0];
    const now = anim ? Number(anim.currentTime ?? 0) % SWEEP_MS : 0;
    const until = (((deg / 360) * SWEEP_MS - now) % SWEEP_MS + SWEEP_MS) % SWEEP_MS;
    return until - SWEEP_MS; // negative: the ping cycle is already running, in phase with the sweep
  }

  function setBase(dots: BaseDot[]) {
    dotsG.innerHTML = dots
      .map((d) => {
        const p = place(d.hook, 0.56, 0.4);
        const { x, y } = xy(p.deg, p.r);
        return `<circle class="bd ${d.pool === "shortfall" ? "short" : d.pool === "clean" ? "ok" : "unk"}" cx="${(x * 2).toFixed(1)}" cy="${(y * 2).toFixed(1)}" r="1.35"/>`;
      })
      .join("");
  }

  function setSepolia(list: SepoliaBlip[]) {
    blipsEl.innerHTML = "";
    for (const b of list) {
      blips.set(b.hook, b);
      const p = place(b.hook, 0.26, 0.24);
      const { x, y } = xy(p.deg, p.r);
      const el = document.createElement("button");
      el.type = "button";
      el.className = `blip ${b.status}${x > 55 ? " left" : ""}`;
      el.style.left = `${x}%`;
      el.style.top = `${y}%`;
      el.style.setProperty("--d", `${phaseDelay(p.deg).toFixed(0)}ms`);
      el.dataset.hook = b.hook;
      el.setAttribute("aria-label", `${b.status} hook ${b.ensName}`);
      const label = b.status === "flagged" ? `<span class="b-name mono">${esc(b.ensName.slice(0, 8))}….hooks.hookwatch.eth</span>` : "";
      el.innerHTML = `<i class="b-ring"></i><i class="b-core"></i>${label}`;
      blipsEl.append(el);
    }
  }

  function showCard(el: HTMLElement) {
    const b = blips.get(el.dataset.hook!);
    if (!b) return;
    card.innerHTML = `
      <p class="bc-name mono">${esc(b.ensName.slice(0, 8))}…<span>.hooks.hookwatch.eth</span></p>
      <b class="bc-verdict ${b.status}">${b.status}</b>
      <ul class="bc-recs mono">
        <li><span>Shortfalls</span><b>${b.shortfalls}</b></li>
        <li><span>Clean</span><b>${b.clean}</b></li>
        <li><span>Worst gap</span><b>${b.worstGap.toFixed(1)}%</b></li>
      </ul>
      <button type="button" class="bc-go mono" data-go>Full lookup →</button>`;
    const left = parseFloat(el.style.left);
    const top = parseFloat(el.style.top);
    card.classList.toggle("flip-x", left > 50);
    card.classList.toggle("flip-y", top > 58);
    card.style.left = `${left}%`;
    card.style.top = `${top}%`;
    card.hidden = false;
    card.querySelector<HTMLButtonElement>("[data-go]")!.onclick = () => {
      hideCard(true);
      opts.onLookup(b.ensName);
    };
  }
  function hideCard(force = false) {
    if (pinned && !force) return;
    pinned = null;
    card.hidden = true;
  }

  const fine = matchMedia("(hover: hover) and (pointer: fine)");
  blipsEl.addEventListener("pointerover", (e) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>(".blip");
    if (el && fine.matches && !pinned) showCard(el);
  });
  scope.addEventListener("pointerleave", () => fine.matches && hideCard());
  blipsEl.addEventListener("click", (e) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>(".blip");
    if (!el) return;
    if (pinned === el) return hideCard(true);
    pinned = el;
    showCard(el);
  });
  blipsEl.addEventListener("focusin", (e) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>(".blip");
    if (el) showCard(el);
  });
  root.addEventListener("focusout", (e) => {
    if (!root.contains(e.relatedTarget as Node)) hideCard(true);
  });
  document.addEventListener("pointerdown", (e) => {
    if (pinned && !scope.contains(e.target as Node)) hideCard(true);
  });
  root.addEventListener("keydown", (e) => e.key === "Escape" && hideCard(true));

  /** Pause every radar animation together, so the pings stay in phase with the sweep. */
  let covered = false;
  const sync = () => root.classList.toggle("paused", covered || document.visibilityState !== "visible");
  document.addEventListener("visibilitychange", sync);
  return {
    setBase,
    setSepolia,
    setCovered(c: boolean) {
      if (c === covered) return;
      covered = c;
      sync();
    },
  };
}
