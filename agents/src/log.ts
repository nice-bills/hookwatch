import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** JSON.stringify replacer: bigints become decimal strings (the web page reads them). */
export function jsonReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

export type RunLoggerOptions = {
  /** Append JSON lines here. Directory is created. */
  filePath?: string;
  /** Echo each line to stdout (on by default; agents print JSON per action). */
  echo?: boolean;
  /** Truncate the file first (the demo does this so run.jsonl is one story). */
  truncate?: boolean;
};

/**
 * Writes one JSON object per agent action, to stdout and to agents/out/run.jsonl.
 */
export class RunLogger {
  readonly filePath?: string;
  readonly echo: boolean;
  readonly records: Record<string, unknown>[] = [];

  constructor(options: RunLoggerOptions = {}) {
    this.filePath = options.filePath;
    this.echo = options.echo ?? true;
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
    const record = { ts: new Date().toISOString(), agent, action, ...data };
    this.records.push(record);
    const line = JSON.stringify(record, jsonReplacer);
    if (this.echo) console.log(line);
    if (this.filePath) appendFileSync(this.filePath, `${line}\n`);
    return record;
  }
}
