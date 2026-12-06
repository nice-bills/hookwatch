// AI replay. The whole transcript is in the HTML at its final size, so nothing below it moves;
// the replay only reveals it: the question is typed into the composer and sent, the tool call
// reports what it is doing, the pools land one by one, and the answer streams in word by word.

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = (base: number, spread: number) => base + Math.random() * spread;

const STEPS = ["calling hookradar · find_route…", "reading hookwatch.pools on hookwatch.eth…", "checking 3 hooks live…"];

export type ChatControl = { finish(): void; replay(): void; onBeforePlay(fn: () => void): void };

export function mountChat(root: HTMLElement, reduce: boolean): ChatControl {
  const parts = [...root.querySelectorAll<HTMLElement>("[data-c]")].sort(
    (a, b) => Number(a.dataset.c) - Number(b.dataset.c),
  );
  const streams = [...root.querySelectorAll<HTMLElement>("[data-stream]")];
  const tool = root.querySelector<HTMLElement>(".tool")!;
  const status = root.querySelector<HTMLElement>(".tool-st")!;
  const composer = root.querySelector<HTMLElement>(".composer")!;
  const input = composer.querySelector<HTMLElement>(".cmp-over")!;
  const typedEl = composer.querySelector<HTMLElement>(".cmp-text")!;
  const bubble = root.querySelector<HTMLElement>(".msg.user p")!;
  const question = bubble.textContent!.trim();
  // On phones the composer sits a screen below the thread, so the question types in its bubble.
  const inBubble = () => matchMedia("(max-width: 560px)").matches;
  let bOn: HTMLElement | null = null;
  let bOff: HTMLElement | null = null;
  const replayBtn = root.querySelector<HTMLButtonElement>("[data-replay]")!;

  // Split each streamed paragraph into word units once. Chips count as one word.
  const words = new Map<HTMLElement, HTMLElement[]>();
  for (const el of streams) {
    const units: HTMLElement[] = [];
    for (const node of [...el.childNodes]) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        (node as HTMLElement).classList.add("w");
        units.push(node as HTMLElement);
      } else if (node.nodeType === Node.TEXT_NODE) {
        const frag = document.createDocumentFragment();
        for (const piece of (node.textContent ?? "").split(/(\s+)/)) {
          if (!piece) continue;
          if (/^\s+$/.test(piece)) frag.append(piece);
          else {
            const w = document.createElement("span");
            w.className = "w";
            w.textContent = piece;
            frag.append(w);
            units.push(w);
          }
        }
        node.replaceWith(frag);
      }
    }
    words.set(el, units);
  }

  let run = 0;

  function reset() {
    root.classList.add("armed");
    parts.forEach((p) => p.classList.remove("shown"));
    words.forEach((ws) => ws.forEach((w) => w.classList.remove("on")));
    tool.classList.remove("done");
    status.textContent = "";
    typedEl.textContent = "";
    composer.classList.remove("typing", "sent");
    input.scrollLeft = 0;
    bubble.textContent = question;
    bubble.parentElement!.classList.remove("drafting");
  }

  async function typeQuestion(id: number) {
    const bubbleMode = inBubble();
    if (bubbleMode) {
      bubble.innerHTML = '<span class="t-on"></span><i class="caret"></i><span class="t-off"></span>';
      [bOn, bOff] = [bubble.querySelector(".t-on"), bubble.querySelector(".t-off")];
      bOff!.textContent = question;
      bubble.parentElement!.classList.add("drafting", "shown");
    } else composer.classList.add("typing");
    for (let i = 1; i <= question.length; i++) {
      if (id !== run) return;
      if (bubbleMode) {
        bOn!.textContent = question.slice(0, i);
        bOff!.textContent = question.slice(i);
      } else {
        typedEl.textContent = question.slice(0, i);
        input.scrollLeft = input.scrollWidth;
      }
      const ch = question[i - 1];
      // A person's rhythm: quick letters, a beat after words, a longer one after a sentence.
      await wait(ch === "." ? jitter(90, 50) : ch === " " ? jitter(14, 24) : jitter(8, 14));
    }
  }

  async function stream(el: HTMLElement, id: number) {
    for (const w of words.get(el)!) {
      if (id !== run) return;
      w.classList.add("on");
      await wait(jitter(12, 14));
    }
  }

  let beforePlay = () => {};
  async function play() {
    beforePlay();
    const id = ++run;
    replayBtn.hidden = true;
    reset();
    const show = (n: number) => parts[n]!.classList.add("shown");
    const alive = () => id === run;

    await wait(60); // caret blinks in the empty box first
    if (!alive()) return;
    await typeQuestion(id);
    await wait(180);
    if (!alive()) return;
    composer.classList.add("sent"); // the send button presses
    await wait(100);
    if (!alive()) return;
    typedEl.textContent = "";
    composer.classList.remove("typing");
    bubble.textContent = question;
    bubble.parentElement!.classList.remove("drafting");
    show(0);
    await wait(240);
    if (!alive()) return;
    show(1);
    await stream(streams[0]!, id);
    await wait(100);
    if (!alive()) return;
    show(2);
    for (const s of STEPS) {
      status.textContent = s;
      status.classList.remove("in");
      void status.offsetWidth; // restart the line's entrance
      status.classList.add("in");
      await wait(300);
      if (!alive()) return;
    }
    tool.classList.add("done");
    status.textContent = "";
    show(3);
    await wait(700); // the three pools land one by one
    if (!alive()) return;
    show(4);
    await stream(streams[1]!, id);
    if (!alive()) return;
    composer.classList.remove("sent");
    replayBtn.hidden = false;
  }

  // Stop the replay where it is and show the whole recorded transcript (a visitor started typing).
  let io: IntersectionObserver | null = null;
  function finish() {
    run++;
    io?.disconnect();
    root.classList.remove("armed");
    tool.classList.add("done");
    status.textContent = "";
    typedEl.textContent = "";
    composer.classList.remove("typing", "sent");
    bubble.textContent = question;
    bubble.parentElement!.classList.remove("drafting");
    replayBtn.hidden = false;
  }
  const control: ChatControl = { finish, replay: () => void play(), onBeforePlay: (fn) => (beforePlay = fn) };

  replayBtn.addEventListener("click", play);
  if (reduce) {
    tool.classList.add("done"); // the full transcript is already on the page
    return control;
  }
  reset();
  io = new IntersectionObserver(
    (entries, obs) => {
      if (entries.some((e) => e.isIntersecting)) {
        obs.disconnect();
        play();
      }
    },
    { threshold: 0.2 },
  );
  io.observe(root);
  return control;
}
