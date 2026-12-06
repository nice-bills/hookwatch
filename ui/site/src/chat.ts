// AI replay. The whole transcript is in the HTML at its final size, so nothing below it moves;
// the replay only reveals it. Typed text keeps its untyped rest as invisible glyphs, so lines
// wrap the same way from the first character to the last.

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function mountChat(root: HTMLElement, reduce: boolean) {
  const parts = [...root.querySelectorAll<HTMLElement>("[data-c]")].sort(
    (a, b) => Number(a.dataset.c) - Number(b.dataset.c),
  );
  const typed = [...root.querySelectorAll<HTMLElement>("[data-type]")];
  const tool = root.querySelector<HTMLElement>(".tool")!;
  const replayBtn = root.querySelector<HTMLButtonElement>("[data-replay]")!;
  // Keep each typed node's original markup so a replay can restore it.
  const source = new Map(typed.map((el) => [el, el.innerHTML]));
  let run = 0;

  function reset() {
    root.classList.add("armed");
    parts.forEach((p) => p.classList.remove("shown"));
    tool.classList.remove("done");
    typed.forEach((el) => {
      const html = source.get(el)!;
      // Wrap text into a visible part and a hidden rest. Leading chips/markup stay whole.
      const tmp = document.createElement("div");
      tmp.innerHTML = html;
      const lead = tmp.querySelector(".verdict-chip");
      const text = (tmp.textContent ?? "").replace(lead?.textContent ?? "", "").trimStart();
      el.innerHTML = `${lead ? lead.outerHTML + " " : ""}<span class="t-on"></span><span class="t-off"></span>`;
      el.querySelector(".t-off")!.textContent = text;
      el.dataset.full = text;
    });
  }

  async function type(el: HTMLElement, id: number, cps: number) {
    const full = el.dataset.full ?? "";
    const on = el.querySelector<HTMLElement>(".t-on")!;
    const off = el.querySelector<HTMLElement>(".t-off")!;
    const step = Math.max(1, Math.round(cps / 60)); // characters per frame
    for (let i = 0; i <= full.length; i += step) {
      if (id !== run) return;
      on.textContent = full.slice(0, i);
      off.textContent = full.slice(i);
      await new Promise((r) => requestAnimationFrame(r));
    }
    on.textContent = full;
    off.textContent = "";
  }

  async function play() {
    const id = ++run;
    replayBtn.hidden = true;
    reset();
    const show = (n: number) => parts[n]!.classList.add("shown");
    show(0);
    await type(typed[0]!, id, 70);
    await wait(380);
    if (id !== run) return;
    show(1);
    await type(typed[1]!, id, 90);
    if (id !== run) return;
    show(2);
    await wait(1100); // the tool call runs
    if (id !== run) return;
    tool.classList.add("done");
    show(3);
    await wait(1500); // the three pools land one by one
    if (id !== run) return;
    show(4);
    await type(typed[2]!, id, 110);
    if (id !== run) return;
    replayBtn.hidden = false;
  }

  replayBtn.addEventListener("click", play);
  if (reduce) {
    tool.classList.add("done"); // the full transcript is already on the page
    return;
  }
  reset();
  new IntersectionObserver(
    (entries, obs) => {
      if (entries.some((e) => e.isIntersecting)) {
        obs.disconnect();
        play();
      }
    },
    { threshold: 0.45 },
  ).observe(root);
}
