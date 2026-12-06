// Live field behind every screen (styles: v7). CSS runs the drift and the ping; this only
// starts sections when they are in view, moves each section's blip to a fresh spot on the
// visible part after every ping, and stops everything while the tab is hidden.
export function mountField(reduce: boolean) {
  if (reduce) return;
  const sections = [...document.querySelectorAll<HTMLElement>("main > section")];
  const place = (s: HTMLElement) => {
    const r = s.getBoundingClientRect();
    const top = Math.max(0, -r.top) + 40;
    const bottom = Math.min(r.height, innerHeight - r.top) - 40;
    if (bottom <= top) return;
    s.style.setProperty("--px", `${(6 + Math.random() * 88).toFixed(1)}%`);
    s.style.setProperty("--py", `${Math.round(top + Math.random() * (bottom - top))}px`);
  };
  sections.forEach((s, i) => {
    s.style.setProperty("--ping", `${(4.6 + (i % 3) * 0.7).toFixed(1)}s`);
    s.style.setProperty("--ping-d", `${(0.6 + (i % 3) * 0.9).toFixed(1)}s`);
    s.addEventListener("animationiteration", (e) => {
      if (e.target === s && e.animationName === "field-ping") place(s);
    });
  });
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const s = e.target as HTMLElement;
      if (e.isIntersecting && !s.classList.contains("field-on")) place(s);
      s.classList.toggle("field-on", e.isIntersecting);
    }
  });
  sections.forEach((s) => io.observe(s));
  const sync = () => document.documentElement.classList.toggle("field-off", document.visibilityState !== "visible");
  document.addEventListener("visibilitychange", sync);
}
