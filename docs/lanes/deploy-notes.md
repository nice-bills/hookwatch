# Lane deploy: notes

## What this lane delivers

- `contracts/script/Deploy.s.sol` — one script that deploys the whole demo against an
  existing v4 deployment. All chain addresses are read at runtime from
  `config/sepolia.json` with `vm.readFile` + `vm.parseJson*`; none are hard-coded.
- `contracts/script/TestToken.sol` — 18-decimal demo ERC20. Deployer gets
  `1_000_000e18`; only the deployer can `mint(address,uint256)`.
- `contracts/script/HookMiner.sol` — local copy of the CREATE2 salt miner (this
  v4-periphery checkout does not ship `utils/HookMiner.sol`). Low 14 address bits must
  equal `AFTER_SWAP_FLAG | AFTER_SWAP_RETURNS_DELTA_FLAG` (`0x44`).
- `contracts/test/Deploy.t.sol` — forks Sepolia, runs the script logic, asserts all
  three pools are initialised with liquidity and that the planted hook skims a direct
  `PoolSwapTest` swap by 18%.
- `deployments/11155111.json` — machine-readable record: tokens, `HookWatch`, both
  hook addresses + salts, and each pool's full `PoolKey` + `poolId`.

## What gets deployed (all on the canonical Sepolia v4 deployment from the config)

| Thing | Constructor / params |
|---|---|
| `hwUSD`, `hwETH` | `TestToken(name, symbol)`, 18 decimals |
| `HookWatch` | `HookWatch(poolManager, v4Quoter)` — constructor is frozen, so the skeleton and the implemented version both work |
| `DisclosedFeeHook` | `(manager, 30)` — honest, takes 0.30% of output, even inside quotes |
| `QuoteDodgingHook` | `(manager, 1800, v4Quoter)` — planted, takes 18% except when the Quoter simulates |
| pool `noHook` | fee 3000, tickSpacing 60, hooks `0x0` |
| pool `disclosedFee` | fee 3000, tickSpacing 60, disclosed hook |
| pool `quoteDodging` | fee 3000, tickSpacing 60, planted hook |

Both hooks are deployed through the canonical CREATE2 proxy
`0x4e59b44847b379578588920cA78FbF26c0B4956C` (address also read from config) at a mined
address whose low 14 bits are `0x44`. Pools are initialised at `sqrtPriceX96 = 2**96`
(1:1) and seeded with `L = 1e21` over ticks `[-6000, 6000]` via the canonical
`PoolModifyLiquidityTest` from the config. Swap sizes around `1e15` wei stay well
inside that range.

## Run it (local anvil fork of Sepolia)

```bash
export PATH="$HOME/.foundry/bin:$PATH"
RPC=$(jq -r .publicRpc config/sepolia.json)   # or copy the string by hand

# Prefer 8546: 8545/8548 are commonly taken by other lanes.
# Pin a fork block so a lagging public RPC cannot serve a missing block mid-run.
anvil --fork-url "$RPC" --fork-block-number 12275130 --port 8546

# In another terminal, from the repo root:
forge script contracts/script/Deploy.s.sol:DeployScript \
  --rpc-url http://127.0.0.1:8546 \
  --broadcast \
  --private-key 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
```

`0xac09…ff80` is anvil key 0 (`0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266`), which holds
the demo tokens and is the only address allowed to mint more. The script writes
`deployments/11155111.json` (chain id comes from the fork, not the file name). The same
command on port 8545 works if that port is free. Kill the anvil afterwards.

### Acceptance

```bash
forge test --match-path 'contracts/test/Deploy.t.sol' --out out-deploy --cache-path cache-deploy
```

and the broadcast above must finish `ONCHAIN EXECUTION COMPLETE & SUCCESSFUL` and write
`deployments/11155111.json`.

## Consuming the deployment (other lanes)

The recorded pool keys are ready to feed straight into viem:

```ts
import deployments from "../deployments/11155111.json";
const { pools, tokens, hookWatch, hooks } = deployments;
// pools.noHook / pools.disclosedFee / pools.quoteDodging
//   -> { currency0, currency1, fee, tickSpacing, hooks, poolId, sqrtPriceX96 }
```

Token addresses are deterministic for a given deployer nonce, so a freshly forked anvil
started from the same Sepolia block reproduces them. Hooks are CREATE2-mined and always
reproduce at the same addresses for the same config. If the fork is taken at a much
later Sepolia block, only the token CREATE addresses can move (the anvil key 0 nonce on
Sepolia is the starting nonce); the hook addresses and pool ids stay the same as long as
the token addresses are the same.

To get tokens from key 0, call `mint(to, amount)` as key 0. Tokens are already approved
to the canonical `PoolModifyLiquidityTest` by the deploy script; approvals to
`PoolSwapTest` / `HookWatch` still need to be made by whoever swaps.

## Known limits / does not do

- Requires the chain to already have the v4 contracts and CREATE2 proxy at the config
  addresses. A bare `anvil` (chain id 31337) is rejected on purpose: the script asserts
  `block.chainid == config.chainId` and that every configured address has code.
- `HookWatch` is deployed as-is with its frozen constructor. The contracts lane's
  implementation shipped on main after this lane was written; the script deploys whatever
  `contracts/src/HookWatch.sol` contains, so re-run it to refresh the record.
- The public Sepolia RPC occasionally lags and makes anvil fail to fetch a block
  (`block not found`) or makes `forge script --broadcast` log `nonce too low` retries.
  Pinning `--fork-block-number` (as above) makes the run deterministic; with the pinned
  block the broadcast finished with no retries and three pools at `L = 1e21`.
- No public-network broadcast was attempted (worker rules). `forge script --broadcast`
  also creates a `broadcast/` artifact directory; it is generated output and was removed.
- `deployments/11155111.json` currently records a local anvil-fork broadcast, so it is a
  demo record, not a live Sepolia deployment.
- The pool range is intentionally narrow (`[-6000, 6000]`); swaps much larger than the
  1e15-wei demo size can run the price to the range edge.
- The test forks the public RPC on every run, so it needs network access and takes ~20 s.

## Verified (local anvil fork, block 12275130)

- `forge test --match-path 'contracts/test/Deploy.t.sol' --out out-deploy --cache-path cache-deploy`
  → 2 passed, 0 failed.
- `forge script … --broadcast` on the pinned fork → exit 0, `ONCHAIN EXECUTION COMPLETE
  & SUCCESSFUL`, writes `deployments/11155111.json`.
- Re-checked on the live fork afterwards with `cast`: all five contracts have code,
  hook addresses end in `0x44`, `bps()` returns 30 and 1800, and all three pool ids
  report `getLiquidity = 1e21` at `sqrtPriceX96 = 2**96`.
