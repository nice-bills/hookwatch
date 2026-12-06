import type { Address } from "viem";
import { hookEnsName, type HookStatus } from "@hookwatch/sdk";
import {
  baseScan,
  baseVerdict,
  type BaseScanHook,
  type BaseScanStatus,
  type PoolStatus,
} from "./base-scan.js";
import { hookCapabilities, hookPermissionFlags } from "./flags.js";
import {
  defaultReputationReader,
  readReputation,
  reputationSummary,
  type HookReputation,
} from "./reputation.js";
import {
  loadRegistry,
  sanitizeRegistryText,
  type RegistryEntry,
  type RegistrySnapshot,
} from "./registry.js";
import { UserInputError, withTimeout } from "./tools.js";

/**
 * `list_hooks`: the hook directory agents browse before they know an address.
 *
 * Sepolia rows come from the HookRegistry (identity) plus ENS (reputation);
 * Base rows come from the committed replay scan, sorted by how many real swaps
 * were checked. Every row decodes the hook's 14 permission bits, so an agent can
 * see what the hook's address lets it do without reading its code.
 */

export type ListHooksChain = "sepolia" | "base" | "all";
export type HooksListChain = "sepolia" | "base";

export type ListHooksInput = {
  chain?: ListHooksChain;
  /** Case-insensitive match on name, address or ENS name. */
  query?: string;
  /** Per-chain row cap. Default 20. */
  limit?: number;
};

export type ListHooksDeps = {
  /** Tests only: replaces the HookRegistry read. */
  registry?: () => Promise<RegistrySnapshot>;
  /** Tests only: replaces the ENS reputation read. */
  reputation?: (hook: Address) => Promise<HookReputation | null>;
  /** Tests only: replaces the committed Base scan hooks. */
  baseHooks?: BaseScanHook[];
};

export type DirectoryRow = {
  chain: HooksListChain;
  hook: Address;
  name: string | null;
  description: string | null;
  /** Name and description are registrant-supplied text, not Hook Radar statements. */
  listedBy?: "registrant";
  registrant: Address | null;
  ensName: string | null;
  /** Registry pools for the hook; null on Base (not indexed there). */
  pools: number | null;
  reputation: HookReputation | null;
  /** True when the ENS reputation read failed: this is not "no record". */
  reputationUnreadable?: boolean;
  /** The 14-bit permission flags that are set, by v4 constant name. */
  permissionFlags: string[];
  /** What those flags let the hook do, in plain words. */
  capabilities: string[];
  verdict: HookStatus;
  /** Base only: pool-level replay result. */
  poolStatus?: PoolStatus;
  /** Base only: what the final user received (context, not the verdict). */
  userStatus?: BaseScanStatus;
  /** Base only: real swaps replayed for this hook. */
  swapsChecked?: number;
};

const MAX_LIMIT = 100;

type SepoliaCandidate = {
  entry: RegistryEntry;
  ensName: string;
  pools: number;
  permissionFlags: string[];
  capabilities: string[];
};

export async function listHooksTool(
  input: ListHooksInput = {},
  deps: ListHooksDeps = {},
): Promise<{ text: string; json: Record<string, unknown> }> {
  const chain = input.chain ?? "all";
  if (chain !== "sepolia" && chain !== "base" && chain !== "all") {
    throw new UserInputError('chain must be "sepolia", "base" or "all".');
  }
  const limit = input.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new UserInputError(`limit must be a whole number from 1 to ${MAX_LIMIT}.`);
  }
  const rawQuery = String(input.query ?? "").trim();
  const query = rawQuery.toLowerCase();

  const wantSepolia = chain !== "base";
  const wantBase = chain !== "sepolia";

  let snapshot: RegistrySnapshot | null = null;
  let sepoliaAll: SepoliaCandidate[] = [];
  if (wantSepolia) {
    snapshot = await (deps.registry ?? loadRegistry)();
    sepoliaAll = snapshot.entries
      .map((entry) => ({
        entry,
        ensName: hookEnsName(entry.hook),
        pools: snapshot!.pools.get(entry.hook.toLowerCase())?.length ?? 0,
        permissionFlags: hookPermissionFlags(entry.hook),
        capabilities: hookCapabilities(entry.hook),
      }))
      .filter((candidate) =>
        matches(
          query,
          candidate.entry.name,
          candidate.entry.hook,
          candidate.ensName,
        ),
      )
      .sort(
        (a, b) =>
          (a.entry.name || a.entry.hook).localeCompare(b.entry.name || b.entry.hook, "en", {
            sensitivity: "base",
          }) || a.entry.hook.localeCompare(b.entry.hook),
      );
  }

  let baseAll: BaseScanHook[] = [];
  if (wantBase) {
    baseAll = (deps.baseHooks ?? baseScan().scan.hooks)
      .filter((entry) => matches(query, entry.hook))
      .sort(
        (a, b) => b.swapsChecked - a.swapsChecked || a.hook.localeCompare(b.hook),
      );
  }

  const sepoliaPage = sepoliaAll.slice(0, limit);
  const basePage = baseAll.slice(0, limit);

  const reputations = snapshot
    ? await sepoliaReputations(sepoliaPage, deps)
    : [];
  const rows: DirectoryRow[] = [
    ...sepoliaPage.map((candidate, index) =>
      sepoliaRow(candidate, reputations[index].reputation, reputations[index].unreadable),
    ),
    ...basePage.map(baseRow),
  ];

  const counts = {
    sepolia: { available: sepoliaAll.length, returned: sepoliaPage.length },
    base: { available: baseAll.length, returned: basePage.length },
  };
  const json: Record<string, unknown> = {
    chain,
    query: rawQuery === "" ? null : rawQuery,
    limit,
    limitScope: chain === "all" ? "per chain" : "total",
    counts,
    totalReturned: rows.length,
    ...(snapshot
      ? {
          registry: {
            address: snapshot.address,
            deployed: snapshot.deployed,
            entries: snapshot.entries.length,
            ...(snapshot.total !== undefined ? { total: snapshot.total } : {}),
            ...(snapshot.partial ? { partial: true } : {}),
            ...(snapshot.error ? { error: snapshot.error } : {}),
          },
        }
      : {}),
    hooks: rows,
  };

  return { text: directoryText(chain, limit, rawQuery, snapshot, rows, counts), json };
}

async function sepoliaReputations(
  page: SepoliaCandidate[],
  deps: ListHooksDeps,
): Promise<Array<{ reputation: HookReputation | null; unreadable: boolean }>> {
  const reader = deps.reputation ? null : defaultReputationReader();
  return Promise.all(
    page.map(async (candidate) => {
      try {
        const read = deps.reputation
          ? deps.reputation(candidate.entry.hook)
          : readReputation(candidate.entry.hook, reader!);
        const reputation = await withTimeout(
          `Reading ENS record for ${candidate.entry.hook}`,
          read,
        );
        // A null answer is not "no record": the resolver answers every hook name, so
        // a null means the read failed. Say so instead of implying no history.
        return { reputation, unreadable: reputation === null };
      } catch {
        return { reputation: null, unreadable: true };
      }
    }),
  );
}

function sepoliaRow(
  candidate: SepoliaCandidate,
  reputation: HookReputation | null,
  unreadable: boolean,
): DirectoryRow {
  const { entry } = candidate;
  return {
    chain: "sepolia",
    hook: entry.hook,
    name: entry.name ? sanitizeRegistryText(entry.name, 32) : null,
    description: entry.description ? sanitizeRegistryText(entry.description, 280) : null,
    listedBy: "registrant",
    registrant: entry.registrant,
    ensName: candidate.ensName,
    pools: candidate.pools,
    reputation,
    reputationUnreadable: unreadable,
    permissionFlags: candidate.permissionFlags,
    capabilities: candidate.capabilities,
    verdict: reputation?.status ?? "unknown",
  };
}

function baseRow(entry: BaseScanHook): DirectoryRow {
  return {
    chain: "base",
    hook: entry.hook,
    name: null,
    description: null,
    registrant: null,
    ensName: null,
    pools: null,
    reputation: null,
    permissionFlags: hookPermissionFlags(entry.hook),
    capabilities: hookCapabilities(entry.hook),
    verdict: baseVerdict(entry.poolStatus),
    poolStatus: entry.poolStatus,
    userStatus: entry.status,
    swapsChecked: entry.swapsChecked,
  };
}

function matches(query: string, ...values: Array<string | null | undefined>): boolean {
  if (query === "") return true;
  return values.some((value) => value != null && value.toLowerCase().includes(query));
}

function directoryText(
  chain: ListHooksChain,
  limit: number,
  rawQuery: string,
  snapshot: RegistrySnapshot | null,
  rows: DirectoryRow[],
  counts: { sepolia: { available: number; returned: number }; base: { available: number; returned: number } },
): string {
  const filter = rawQuery === "" ? "" : ` matching "${sanitizeRegistryText(rawQuery, 80)}"`;
  const scope = chain === "all" ? `, up to ${limit} per chain` : "";
  const lines: string[] = [
    `Hook directory${filter}: ${rows.length} hook(s) shown${scope}.`,
  ];

  if (chain !== "base") {
    if (!snapshot || !snapshot.deployed) {
      lines.push(
        "Sepolia: the HookRegistry is not deployed (its address is the zero address), so there are no Sepolia rows.",
      );
    } else if (snapshot.error) {
      lines.push(`Sepolia: the HookRegistry could not be read (${snapshot.error}).`);
    } else if (counts.sepolia.returned === 0) {
      lines.push(
        counts.sepolia.available === 0
          ? "Sepolia: the HookRegistry has no entries yet."
          : "Sepolia: no registry entry matches that query.",
      );
    } else {
      lines.push(
        `Sepolia registry: ${counts.sepolia.returned} of ${counts.sepolia.available} entries.`,
      );
      for (const row of rows.filter((r) => r.chain === "sepolia")) {
        const listed =
          row.name !== null ? `"${row.name}" (listed by registrant)` : "unnamed hook";
        const description =
          row.description !== null
            ? ` · description: "${row.description}" (listed by registrant)`
            : "";
        const record =
          row.reputationUnreadable || !row.reputation
            ? "record unreadable"
            : reputationSummary(row.reputation);
        lines.push(
          `${listed} — ${row.hook} (${row.ensName})${description} · ` +
            `${row.pools ?? 0} pool(s) · ${record} · ` +
            `flags: ${flagText(row)}`,
        );
      }
    }
  }

  if (chain !== "sepolia") {
    if (counts.base.returned === 0) {
      lines.push(
        counts.base.available === 0
          ? "Base: no hook in the committed scan matches that query."
          : "Base: no scanned hook matches that query.",
      );
    } else {
      lines.push(
        `Base committed scan: top ${counts.base.returned} of ${counts.base.available} hooks by swaps checked.`,
      );
      for (const row of rows.filter((r) => r.chain === "base")) {
        lines.push(
          `${row.hook} — pool-level ${row.poolStatus} over ${row.swapsChecked} replayed swap(s) · ` +
            `flags: ${flagText(row)}`,
        );
      }
    }
  }

  if (chain !== "base" && snapshot && !snapshot.deployed) {
    lines.push(
      "The HookRegistry address is the zero address, so it is treated as not deployed: nothing to list.",
    );
  }
  return lines.join("\n");
}

function flagText(row: DirectoryRow): string {
  const flags = row.permissionFlags.length > 0 ? row.permissionFlags.join(", ") : "none";
  const can = row.capabilities.length > 0 ? ` · can: ${row.capabilities.join(", ")}` : "";
  return `${flags}${can}`;
}
