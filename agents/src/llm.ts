import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { jsonReplacer } from "./log";

export const DEFAULT_LLM_ENDPOINT = "https://lighthouse.dphn.ai/run/text-v/v1";
export const DEFAULT_LLM_MODEL = "deepseek-ai/DeepSeek-V4.1-Flash";
export const DEFAULT_KEY_PATH = join(homedir(), ".config/dphn/key");

const SYSTEM_PROMPT = [
  "You are the narrator for Hook Watch, a Uniswap v4 swap router that proves whether a hook",
  "paid what the official quoter promised. The deterministic code has already made the routing",
  "decision; your only job is to explain it in plain English for a non-expert trader.",
  "Use 3 to 5 short sentences. Do not invent numbers, do not recommend a different action,",
  "and do not claim anything the provided decision data does not contain.",
].join(" ");

/** Reads the dphn key at runtime. Never log the returned value. */
export function readDphnKey(keyPath: string = DEFAULT_KEY_PATH): string | null {
  try {
    const key = readFileSync(keyPath, "utf8").trim();
    return key.length > 0 ? key : null;
  } catch {
    return null;
  }
}

export type ExplainOptions = {
  /** Override key lookup (tests). */
  key?: string;
  keyPath?: string;
  endpoint?: string;
  model?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

/**
 * Asks an OpenAI-compatible chat endpoint (dphn) to narrate an already-made decision.
 * Returns null when the key is absent or the call fails; callers fall back to a
 * deterministic sentence. The key is only ever used in the Authorization header.
 */
export async function explainDecision(
  decision: unknown,
  options: ExplainOptions = {},
): Promise<string | null> {
  const key = options.key ?? readDphnKey(options.keyPath);
  if (!key) return null;

  const endpoint = (options.endpoint ?? process.env.HOOKWATCH_LLM_ENDPOINT ?? DEFAULT_LLM_ENDPOINT)
    .replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const messages = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: JSON.stringify(decision, jsonReplacer) },
  ];

  // The model is a reasoner: it can spend the whole completion budget thinking and
  // return `content: null`. Narration needs no thinking, so ask for none first, then
  // retry with a large budget if the server ignores the hint.
  const attempts = [
    { reasoning_effort: "none", max_tokens: 512 },
    { max_tokens: 2048 },
  ];

  for (const attempt of attempts) {
    const body = {
      model: options.model ?? DEFAULT_LLM_MODEL,
      temperature: 0.2,
      ...attempt,
      messages,
    };
    try {
      const response = await fetchImpl(`${endpoint}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
      });
      if (!response.ok) continue;
      const json = (await response.json()) as {
        choices?: Array<{ message?: { content?: unknown } }>;
      };
      const text = json.choices?.[0]?.message?.content;
      if (typeof text === "string" && text.trim().length > 0) return text.trim();
    } catch {
      return null;
    }
  }
  return null;
}

export type RefusalNarration = {
  pool: string;
  /** "flagged" for a recorded shortfall, "quote reverted" for a refused quote. */
  reason: string;
  /** Where the flag came from: ens, onchain or ens+onchain. */
  source?: string;
};

function describeRefusal(refusal: RefusalNarration): string {
  if (refusal.reason.startsWith("flagged")) {
    return `${refusal.pool} (flagged: settled below quote, source: ${refusal.source ?? "onchain"})`;
  }
  if (refusal.reason.includes("quote reverted")) {
    // A reverted quote has no record and no shortfall: never accuse it of one.
    return `${refusal.pool} (quote reverted)`;
  }
  return `${refusal.pool} (${refusal.reason})`;
}

/** Deterministic fallback when the LLM is not configured or is unreachable. */
export function deterministicExplanation(decision: {
  chosen?: string;
  refused?: Array<string | RefusalNarration>;
  /** Pools skipped for a transport/API failure; never described as refused. */
  unavailable?: string[];
  reason?: string;
}): string {
  const refused = (decision.refused ?? []).map((entry) =>
    typeof entry === "string"
      ? // Legacy callers pass bare labels; never imply a shortfall we cannot name.
        { pool: entry, reason: "refused", source: undefined }
      : entry,
  );
  const unavailable = decision.unavailable ?? [];

  if (!decision.chosen) {
    const details = [
      ...refused.map(describeRefusal),
      ...unavailable.map((pool) => `${pool} (unavailable)`),
    ];
    const detailText = details.length > 0 ? ` ${details.join(", ")}.` : "";
    const usedEns = refused.some(
      (entry) => entry.reason.startsWith("flagged") && entry.source?.includes("ens"),
    );
    const sourceText = usedEns
      ? " Some of these refusals were read from ENS + on-chain records."
      : "";
    return `No pool passed the safety check, so the trade was refused.${detailText}${sourceText} ${decision.reason ?? ""}`.trim();
  }

  let skipped: string;
  if (refused.length > 0) {
    skipped = ` It skipped ${refused.map(describeRefusal).join(", ")}.`;
  } else if (unavailable.length > 0) {
    skipped = ` It skipped ${unavailable.join(", ")} (unavailable), so it did not claim a result there.`;
  } else {
    skipped = " Every candidate pool was clean.";
  }
  const usedEns = refused.some(
    (entry) => entry.reason.startsWith("flagged") && entry.source?.includes("ens"),
  );
  const source = usedEns
    ? "The choice came from Hook Watch records, read from ENS + on-chain records, not from a price guess."
    : "The choice came from on-chain Hook Watch records, not from a price guess.";
  return `The trade was routed through ${decision.chosen}.${skipped} ${source}`;
}
