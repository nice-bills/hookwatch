// "Ask Hook Radar": the real chat box under the recorded replay.
// POSTs {message, history} to the hosted agent (docs/ASK-AGENT-SPEC.md) and shows each tool call
// as a chip, then the answer word by word. The agent runs on a free server that sleeps: the page
// wakes it on load, and a question asked while it wakes keeps retrying (with a "waking" line)
// instead of giving up. If it never answers, the page says so and offers the recorded run; it
// never swaps it in on its own. Everything the server returns is shown as text, never as HTML.
import type { ChatControl } from "./chat.ts";
import { currentWallet, mountWalletButton, swapCard, validSwap } from "./wallet.ts";

export const ASK_URL = "https://hookradar-mcp.onrender.com/ask";
const HEALTH_URL = ASK_URL.replace(/\/ask$/, "/health");
const MAX = 400;
const TRY_MS = 60_000; // one request; a cold start holds the first one for 30-60 s
const WAKE_MS = 100_000; // keep retrying a sleeping server this long before giving up
const COLD = new Set([502, 503, 504]); // what the host answers while the server boots

type ToolCall = { name: string; args?: unknown; result?: unknown };
type AskReply = { answer?: string; toolCalls?: ToolCall[]; refused?: boolean; limited?: boolean; swap?: unknown };
type Turn = { role: "user" | "assistant"; content: string };

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function el(tag: string, cls: string, text?: string) {
  const n = document.createElement(tag);
  n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

/** One short phrase for a tool call's chip, e.g. "find_route → 3 pools". */
export function summarize(tc: ToolCall): string {
  let r: any = tc.result;
  if (typeof r === "string") {
    try {
      r = JSON.parse(r);
    } catch {
      const m = r.match(/\b(flagged|clean|unknown)\b/i);
      return `${tc.name} → ${m ? m[1].toLowerCase() : "done"}`;
    }
  }
  // MCP-style {content:[{type:"text",text}]} wrappers.
  if (r && Array.isArray(r.content) && r.content[0]?.text) return summarize({ name: tc.name, result: r.content[0].text });
  const n = (k: string) => (r && Array.isArray(r[k]) ? r[k].length : null);
  const plural = (x: number, w: string) => `${x} ${w}${x === 1 ? "" : "s"}`;
  let what = "done";
  if (n("candidates") != null) what = plural(n("candidates")!, "pool");
  else if (n("pools") != null) what = plural(n("pools")!, "pool");
  else if (n("hooks") != null) what = plural(n("hooks")!, "hook");
  else if (n("proofs") != null) what = plural(n("proofs")!, "proof");
  else if (r && typeof r.status === "string") what = r.status;
  else if (r && typeof r.verdict === "string") what = r.verdict;
  else if (Array.isArray(r)) what = plural(r.length, "result");
  return `${tc.name} → ${what}`;
}

export function mountAsk(root: HTMLElement, chat: ChatControl, reduce: boolean) {
  const form = root.querySelector<HTMLFormElement>("[data-ask]")!;
  const field = form.querySelector<HTMLInputElement>(".cmp-field")!;
  const send = form.querySelector<HTMLButtonElement>(".cmp-send")!;
  const count = form.querySelector<HTMLElement>("[data-count]")!;
  const sugg = root.querySelector<HTMLElement>("[data-sugg]")!;
  const body = root.querySelector<HTMLElement>(".chat-body")!;
  const label = root.querySelector<HTMLElement>("[data-chat-label]")!;
  const liveLabel = label.textContent!;
  const wakeLine = root.querySelector<HTMLElement>("[data-wake]");
  let history: Turn[] = [];
  let busy = false;
  let awake = false;

  // Wake the free server as soon as the page loads, so the first question is quick. Say so only
  // if it is slow; the box stays usable the whole time.
  const slow = setTimeout(() => {
    if (!awake && wakeLine) wakeLine.hidden = false;
  }, 2500);
  const markAwake = () => {
    awake = true;
    clearTimeout(slow);
    if (wakeLine) wakeLine.hidden = true;
  };
  void (async () => {
    const end = Date.now() + WAKE_MS;
    while (!awake && Date.now() < end) {
      try {
        const r = await fetch(HEALTH_URL, { cache: "no-store", signal: AbortSignal.timeout(TRY_MS) });
        if (r.ok) return markAwake();
      } catch {}
      await wait(4000);
    }
    clearTimeout(slow);
    if (wakeLine) wakeLine.hidden = true;
  })();

  const setCount = () => {
    count.textContent = `${field.value.length}/${MAX}`;
    count.classList.toggle("near", field.value.length > MAX - 40);
    send.classList.toggle("ready", field.value.trim().length > 0 && !busy);
  };
  const setBusy = (b: boolean) => {
    busy = b;
    field.disabled = b;
    send.disabled = b;
    sugg.querySelectorAll("button").forEach((x) => ((x as HTMLButtonElement).disabled = b));
    form.classList.toggle("busy", b);
    setCount();
  };

  // A visitor taking over stops the recorded replay where it is.
  field.addEventListener("focus", () => chat.finish());
  field.addEventListener("input", setCount);
  chat.onBeforePlay(() => {
    body.querySelectorAll(".live-msg").forEach((n) => n.remove());
    label.textContent = "Recorded run · find_route output from hookradar-mcp";
    root.classList.add("talking");
    history = [];
    body.scrollTo({ top: 0 });
  });

  const scrollDown = () => body.scrollTo({ top: body.scrollHeight, behavior: reduce ? "auto" : "smooth" });

  async function streamText(p: HTMLElement, text: string) {
    if (reduce) {
      p.textContent = text;
      return;
    }
    const parts = text.split(/(\s+)/);
    for (const part of parts) {
      if (!part) continue;
      if (/^\s+$/.test(part)) p.append(part);
      else {
        p.append(el("span", "lw", part));
        await wait(14 + Math.random() * 16);
      }
    }
  }

  async function ask(message: string) {
    message = message.trim().slice(0, MAX);
    if (!message || busy) return;
    chat.finish();
    label.textContent = liveLabel;
    root.classList.add("talking");
    clearTimeout(slow); // the pending chip says "waking" from here on
    if (wakeLine) wakeLine.hidden = true;
    const user = el("div", "msg user live-msg");
    user.append(el("p", "", message));
    const bot = el("div", "msg bot live-msg");
    const pending = el("div", "tool mono pending");
    pending.innerHTML = '<span class="tool-ic" aria-hidden="true"><i class="t-spin"></i></span>';
    pending.append(el("span", "tool-name", "asking Hook Radar…"));
    bot.append(pending);
    if (!body.querySelector(".live-msg")) body.append(el("p", "live-sep live-msg mono", "Live · your questions"));
    body.append(user, bot);
    field.value = "";
    setBusy(true);
    scrollDown();

    let reply: AskReply | null = null;
    const pendingName = pending.querySelector<HTMLElement>(".tool-name")!;
    const end = Date.now() + WAKE_MS;
    for (let n = 0; !reply && Date.now() < end; n++) {
      if (n > 0) {
        pendingName.textContent = "waking the live agent… the free server takes up to a minute";
        await wait(3000);
      }
      try {
        const res = await fetch(ASK_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ message, history: history.slice(-6), ...(currentWallet() ? { wallet: currentWallet() } : {}) }),
          signal: AbortSignal.timeout(Math.min(TRY_MS, Math.max(5000, end - Date.now()))),
        });
        if (res.status === 429) reply = { limited: true };
        else if (res.ok) reply = (await res.json()) as AskReply;
        else if (!COLD.has(res.status)) break;
      } catch {}
    }
    pending.remove();
    if (reply) markAwake();

    if (!reply) {
      const note = el("p", "ask-note", "The live agent did not answer. Ask again in a moment, or ");
      const see = el("button", "ask-link", "watch a recorded run");
      see.type = "button";
      see.addEventListener("click", () => chat.replay());
      note.append(see, ".");
      bot.append(note);
      scrollDown();
      setBusy(false);
      field.focus({ preventScroll: true });
      return;
    }

    if (reply.limited) {
      bot.append(el("p", "ask-note amber", reply.answer || "Hook Radar has hit its question limit for now. Try again in a little while."));
    } else {
      for (const tc of reply.toolCalls ?? []) {
        const chip = el("div", "tool mono done");
        chip.innerHTML =
          '<span class="tool-ic" aria-hidden="true"><svg viewBox="0 0 16 16"><path d="M3 8.5l3.2 3L13 4.5"/></svg></span>';
        chip.append(el("span", "tool-name", summarize(tc)));
        bot.append(chip);
        scrollDown();
        if (!reduce) await wait(220);
      }
      const p = el("p", reply.refused ? "ask-answer refused" : "ask-answer");
      bot.append(p);
      const answer = (reply.answer ?? "").trim() || "No answer came back.";
      await streamText(p, answer);
      if (reply.swap != null) {
        if (validSwap(reply.swap)) bot.append(swapCard(reply.swap));
        else bot.append(el("p", "ask-note amber", "The prepared swap did not pass the page's safety checks (Sepolia, Hook Radar contracts only), so there is nothing to sign."));
      }
      history.push({ role: "user", content: message }, { role: "assistant", content: answer.slice(0, 600) });
      history = history.slice(-6);
    }
    scrollDown();
    setBusy(false);
    field.focus({ preventScroll: true });
  }

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    void ask(field.value);
  });
  sugg.addEventListener("click", (e) => {
    const b = (e.target as Element).closest<HTMLButtonElement>("button[data-prompt]");
    if (b) void ask(b.dataset.prompt!);
  });
  document.querySelectorAll<HTMLButtonElement>("[data-wallet]").forEach(mountWalletButton);
  setCount();
}
