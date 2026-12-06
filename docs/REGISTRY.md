# Hook Registry

**Inspired by ERC-8004, applied to Uniswap v4 hooks.** A permissionless on-chain directory of hooks and the pools they own. Live on Sepolia at [`0xc462Ba172F57e8A8a735a4e9DAD296E1C550Bd2d`](https://sepolia.etherscan.io/address/0xc462Ba172F57e8A8a735a4e9DAD296E1C550Bd2d) (Sourcify exact match).

## What it is

One contract, [`contracts/src/registry/HookRegistry.sol`](../contracts/src/registry/HookRegistry.sol), with no admin, no owner, no upgrade path and no delete. Anyone may list a hook. Only the address that listed it may add pools to it. Anything written stays written.

An entry holds the hook address, who listed it, when, a short name (32 bytes) and a description (280 bytes). Pools are attached as full v4 `PoolKey`s and checked against the canonical `PoolManager`: the pool must be initialized and its `hooks` field must be the listed hook. At most 16 pools per hook, ever.

## Why

An agent that wants to use a hook has no way to find one, and no way to tell a hook with a good record from a stranger. The registry is the missing first step: a public list with a stable name per hook.

## The three ERC-8004 pillars, mapped to hooks

ERC-8004 defines identity, reputation and validation for agents. The registry maps the same three to v4 hooks:

1. **Identity.** The registry entry plus the ENS name `<40-char hook hex>.hooks.hookwatch.eth`. Listing is permissionless; the registrant can add pools; nobody can rename, edit or remove an entry.
2. **Reputation.** Not opinions or feedback. It is Hook Radar's on-chain `ShortfallProof` record, served through ENS by `HookStatusResolver`: `hookwatch.status`, `hookwatch.clean`, `hookwatch.shortfalls`, `hookwatch.worst-gap-bps`, `hookwatch.last-proof`. The resolver reads the router at lookup time, so no one can edit its answer. Two honest limits: the name owner (us, on testnet) could repoint the resolver, and the candidate pool list in `hookwatch.pools` is a plain text record the owner writes.
3. **Validation.** Two checks. The in-swap check: the Hook Radar router compares the `V4Quoter` quote with what the `PoolManager` settled, in the same transaction. And the MCP live check: a simulation of an ordinary swap against the quote at one block.

## List a hook

The hook must already be deployed. Pools are optional at listing time; add them later with `addPools` (registrant only).

```bash
# Placeholders only. Sepolia, testnet key. Never paste a real key into a command.
export SEPOLIA_RPC_URL="https://sepolia.example/rpc"
export PRIVATE_KEY="0x..."   # a testnet-only key that holds no real funds

cast send 0xc462Ba172F57e8A8a735a4e9DAD296E1C550Bd2d \
  'register(address,string,string,(address,address,uint24,int24,address)[])' \
  0xYourHookAddress \
  "My hook" \
  "What it does, in one line." \
  '[]' \
  --rpc-url "$SEPOLIA_RPC_URL" \
  --private-key "$PRIVATE_KEY"
```

The last argument is the pool list. Empty is fine. To attach one, pass a real initialized pool:

```bash
cast send 0xc462Ba172F57e8A8a735a4e9DAD296E1C550Bd2d \
  'register(address,string,string,(address,address,uint24,int24,address)[])' \
  0xYourHookAddress "My hook" "What it does, in one line." \
  '[(0xCurrency0,0xCurrency1,3000,60,0xYourHookAddress)]' \
  --rpc-url "$SEPOLIA_RPC_URL" --private-key "$PRIVATE_KEY"
```

The `hookwatch` CLI can build the same call without signing it:

```bash
hookwatch register --hook 0xYourHookAddress --name "My hook" \
  --description "What it does, in one line."
```

It prints the calldata and a `cast send` line; it never signs. Add pools with a repeated
`--pool currency0,currency1,fee,tickSpacing`.

## How agents read it

- **`list_hooks`** — the directory. Sepolia rows come from the registry plus ENS reputation; Base rows come from the committed replay scan. Every row decodes the hook's v4 permission bits.
- **`find_route`** — takes the token pair and amount, builds candidates from ENS and the registry, drops flagged pools, and ranks hooks with a clean recorded history above hooks that only passed a live check.
- **`check_hook`** — one hook by address or ENS name.

## Honest limits

- **Anyone can list any hook.** The only checks are that the address has code, is not already listed, and that any attached pool is initialized and belongs to it. No review, no curation.
- **Listing is not trust.** A registry entry says a hook exists and someone was willing to put their address next to it. It says nothing about behaviour.
- **Trust comes only from the proof record.** `clean` means clean on trades through Hook Radar. `unknown` means no evidence either way. A listed hook with no proofs is still a stranger.
- **Nothing can be deleted.** A bad or abandoned listing stays, with its registrant on record. That is the cost of having no admin.
- **The registrant cannot change the entry.** They can only add pools, up to 16. A wrong name or description is permanent.
- **First lister wins.** Someone else can list your hook before you, and you cannot reclaim it. Contract follow-up after the hackathon: let `msg.sender == hook` (or the hook's `owner()`) claim the entry.
- **Sepolia only.**
