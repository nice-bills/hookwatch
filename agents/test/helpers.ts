import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DryChain } from "../src/dry";
import { loadDeployment } from "../src/config";
import { hookEnsName } from "../src/ens";
import { RunLogger } from "../src/log";
import { createHookStatusLookup, type EnsTextGetter } from "../src/lookup";
import { createQuoteFn } from "../src/quote";
import type { Deployment } from "../src/types";

export function tempLogPath(name: string): string {
  return join(mkdtempSync(join(tmpdir(), "hookwatch-agents-")), `${name}.jsonl`);
}

export type Fixture = {
  deployment: Deployment;
  chain: DryChain;
  logger: RunLogger;
  lookupHookStatus: ReturnType<typeof createHookStatusLookup>;
  quote: ReturnType<typeof createQuoteFn>;
};

export function fixture(overrides: { logger?: RunLogger; getText?: EnsTextGetter } = {}): Fixture {
  const deployment = loadDeployment({ preferFixture: true });
  const chain = new DryChain({ deployment });
  const logger = overrides.logger ?? new RunLogger({ echo: false });
  const ensNames: Record<string, string> = {};
  for (const hook of deployment.hooks) {
    ensNames[hook.address.toLowerCase()] = hookEnsName(hook.address);
  }
  const getText: EnsTextGetter =
    overrides.getText ??
    (async (name) =>
      deployment.hooks.find((h) => hookEnsName(h.address) === name || h.ensName === name)?.ensStatus ??
      null);
  const lookupHookStatus = createHookStatusLookup({ chain, ensNames, getText });
  const quote = createQuoteFn({
    chain,
    tradingApiUrl: "https://trade-api.example/v1",
    chainId: 11155111,
    swapper: chain.account(),
  });
  return { deployment, chain, logger, lookupHookStatus, quote };
}

export function poolByLabel(deployment: Deployment, match: string) {
  const pool = deployment.pools.find((p) => p.label.includes(match));
  if (!pool) throw new Error(`no pool matching ${match}`);
  return pool;
}
