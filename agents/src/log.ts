import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** JSON.stringify replacer: bigints become decimal strings (the web page reads them). */
export function jsonReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

export type AgentRole = "canary" | "trader";

/** The agents' names in ENS. Overridable with CANARY_ENS / TRADER_ENS. */
export const DEFAULT_CANARY_ENS = "canary.hookwatch.eth";
export const DEFAULT_TRADER_ENS = "trader.hookwatch.eth";

export function agentEnsNames(
  env: Record<string, string | undefined> = process.env,
): Record<AgentRole, string> {
  const pick = (value: string | undefined, fallback: string) => value?.trim() || fallback;
  return {
    canary: pick(env.CANARY_ENS, DEFAULT_CANARY_ENS),
    trader: pick(env.TRADER_ENS, DEFAULT_TRADER_ENS),
  };
}

export type RunLoggerOptions = {
  /** Append JSON lines here. Directory is created. */
  filePath?: string;
  /** Echo each line to stdout (on by default; agents print JSON per action). */
  echo?: boolean;
  /** Truncate the file first (the demo does this so run.jsonl is one story). */
  truncate?: boolean;
  /** Agent ENS identities stamped onto every canary/trader record. */
  agentNames?: Partial<Record<AgentRole, string>>;
};

/**
 * Writes one JSON object per agent action, to stdout and to agents/out/run.jsonl.
 */
export class RunLogger {
  readonly filePath?: string;
  readonly echo: boolean;
  readonly records: Record<string, unknown>[] = [];
  private readonly agentNames: Partial<Record<AgentRole, string>>;

  constructor(options: RunLoggerOptions = {}) {
    this.filePath = options.filePath;
    this.echo = options.echo ?? true;
    this.agentNames = options.agentNames ?? {};
    if (this.filePath) {
      mkdirSync(dirname(this.filePath), { recursive: true });
      if (options.truncate) writeFileSync(this.filePath, "");
    }
  }

  log(
    agent: "canary" | "trader" | "system",
    action: string,
    data: Record<string, unknown> = {},
  ): Record<string, unknown> {
    const ens = agent === "system" ? undefined : this.agentNames[agent];
    const record = {
      ts: new Date().toISOString(),
      agent,
      ...(ens ? { ens } : {}),
      action,
      ...data,
    };
    this.records.push(record);
    const line = JSON.stringify(record, jsonReplacer);
    if (this.echo) console.log(line);
    if (this.filePath) appendFileSync(this.filePath, `${line}\n`);
    return record;
  }
}
