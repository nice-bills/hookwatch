// The SDK reads process.env for optional overrides; browsers have no `process`.
const g = globalThis as unknown as { process?: { env: Record<string, string | undefined> } };
g.process ??= { env: {} };
export {};
