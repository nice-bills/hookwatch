// Pinned swap story: one real proof, scrubbed by scroll. The section is tall; its stage sticks
// for the length of it, and scroll progress drives transform/opacity on a handful of nodes.
// Reduced motion: the section is one normal-height screen showing the end state.

export type StoryData = {
  amountIn: string; // "0.001 hwUSD"
  hookShort: string;
  quoted: string; // "0.000997 hwETH"
  paid: string;
  paidRatio: number; // 0..1
  gapPct: number; // 18.0
  proofId: number;
  block: number;
  txUrl: string | null;
  txShort: string | null;
};

const clamp = (v: number) => Math.min(1, Math.max(0, v));
const seg = (p: number, a: number, b: number) => clamp((p - a) / (b - a));
const ease = (t: number) => 1 - Math.pow(1 - t, 3);

export function mountStory(section: HTMLElement, reduce: boolean) {
  const q = <T extends HTMLElement = HTMLElement>(s: string) => section.querySelector(s) as T;
  const steps = [...section.querySelectorAll<HTMLElement>("[data-step]")];
  const swap = q("[data-s-swap]");
  const qfill = q("[data-s-qfill]");
  const pfill = q("[data-s-pfill]");
  const gap = q("[data-s-gap]");
  const gapLine = q("[data-s-gapline]");
  const gapNum = q("[data-s-gapnum]");
  const quotedEl = q("[data-s-quoted]");
  const paidEl = q("[data-s-paid]");
  const stamp = q<HTMLAnchorElement>("[data-s-stamp]");
  const stampMeta = q("[data-s-stampmeta]");
  let data: StoryData | null = null;
  let span = 1;
  let last = -1;
  let lastStep = -2;
  // Write a style only when it changes, so an idle scroll frame costs nothing.
  const memo = new WeakMap<HTMLElement, Record<string, string>>();
  const set = (el: HTMLElement, prop: "opacity" | "transform" | "pointerEvents", v: string) => {
    const m = memo.get(el) ?? {};
    if (m[prop] === v) return;
    m[prop] = v;
    memo.set(el, m);
    el.style[prop] = v;
  };

  const measure = () => {
    span = Math.max(1, section.offsetHeight - innerHeight);
  };

  function paint(p: number) {
    if (Math.abs(p - last) < 0.0005) return;
    last = p;
    const ratio = data?.paidRatio ?? 0.82;
    const s0 = ease(seg(p, 0.02, 0.16)); // swap goes in
    const s1 = ease(seg(p, 0.16, 0.38)); // quote fills
    const s2 = ease(seg(p, 0.38, 0.6)); // paid fills, short
    const s3 = ease(seg(p, 0.6, 0.74)); // gap lights up
    const s4 = ease(seg(p, 0.76, 0.9)); // stamp
    set(swap, "opacity", (0.25 + 0.75 * s0).toFixed(3));
    set(swap, "transform", `translateX(${((1 - s0) * -24).toFixed(1)}px)`);
    set(qfill, "transform", `scaleX(${s1.toFixed(3)})`);
    set(pfill, "transform", `scaleX(${(s2 * ratio).toFixed(3)})`);
    set(gap, "opacity", s3.toFixed(3));
    set(gapLine, "opacity", s3.toFixed(3));
    set(gapLine, "transform", `translateY(${((1 - s3) * 8).toFixed(1)}px)`);
    const num = data ? `${(data.gapPct * s3).toFixed(1)}%` : "—";
    if (gapNum.textContent !== num) gapNum.textContent = num;
    set(stamp, "opacity", s4.toFixed(3));
    set(stamp, "transform", `rotate(${(-6 + 4 * s4).toFixed(2)}deg) scale(${(1.35 - 0.35 * s4).toFixed(3)})`);
    set(stamp, "pointerEvents", s4 > 0.6 ? "auto" : "none");
    const active = [s0, s1, s2, s3, s4].filter((v) => v > 0.5).length - 1;
    if (active !== lastStep) {
      lastStep = active;
      steps.forEach((el, i) => el.classList.toggle("on", i <= active));
    }
  }

  function fill(d: StoryData) {
    data = d;
    swap.innerHTML = `Swap <b>${d.amountIn}</b> through hook <b>${d.hookShort}</b>`;
    quotedEl.textContent = d.quoted;
    paidEl.textContent = d.paid;
    gap.style.setProperty("--from", String(d.paidRatio));
    stampMeta.textContent = `Proof #${d.proofId} · block ${d.block.toLocaleString("en-US")}${d.txShort ? ` · ${d.txShort} ↗` : ""}`;
    if (d.txUrl) stamp.href = d.txUrl;
    last = -1;
    paint(reduce ? 1 : current());
  }
  // Read the section's live position (content above it can change height after a lookup).
  const current = () => clamp(-section.getBoundingClientRect().top / span);

  if (reduce) {
    section.classList.add("static");
    paint(1);
    return { fill, onScroll() {}, measure() {} };
  }
  measure();
  addEventListener("resize", () => {
    measure();
    last = -1;
    paint(current());
  });
  paint(current());
  return {
    fill,
    measure,
    onScroll() {
      paint(current());
    },
  };
}
