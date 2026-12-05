// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {TestToken} from "./TestToken.sol";
import {HookMiner} from "./HookMiner.sol";
import {HookWatch} from "../src/HookWatch.sol";
import {DisclosedFeeHook, QuoteDodgingHook} from "../src/TakeHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IQuoter} from "v4-periphery/src/interfaces/IQuoter.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {PoolModifyLiquidityTest} from "v4-core/src/test/PoolModifyLiquidityTest.sol";

/// @title Hook Watch demo deployment
/// @notice Deploys the two demo tokens, HookWatch, the honest planted hooks and three
/// seeded pools on an existing v4 deployment. Every chain address comes from
/// `config/sepolia.json` (read at runtime); nothing is hard-coded here.
///
/// Run against a local anvil fork (see docs/lanes/deploy-notes.md):
///   anvil --fork-url <publicRpc> --port 8546
///   forge script contracts/script/Deploy.s.sol:DeployScript \
///     --rpc-url http://127.0.0.1:8546 --broadcast --private-key <anvil key 0>
contract DeployScript is Script {
    using PoolIdLibrary for PoolKey;

    string internal constant CONFIG_PATH = "config/sepolia.json";

    uint24 internal constant POOL_FEE = 3000;
    int24 internal constant TICK_SPACING = 60;
    int24 internal constant TICK_LOWER = -6000;
    int24 internal constant TICK_UPPER = 6000;
    uint256 internal constant LIQUIDITY = 1e21;

    /// @dev 2**96: price 1:1.
    uint160 internal constant SQRT_PRICE_1_1 = 79228162514264337593543950336;

    struct Config {
        uint256 chainId;
        address poolManager;
        address quoter;
        address poolSwapTest;
        address poolModifyLiquidityTest;
        address create2Deployer;
    }

    struct PoolInfo {
        PoolKey key;
        PoolId id;
    }

    struct Deployment {
        Config config;
        address deployer;
        address hwUSD;
        address hwETH;
        address hookWatch;
        address disclosedFeeHook;
        bytes32 disclosedFeeSalt;
        address quoteDodgingHook;
        bytes32 quoteDodgingSalt;
        PoolInfo noHook;
        PoolInfo disclosedFee;
        PoolInfo quoteDodging;
    }

    /// @notice Broadcast entry point. Sender comes from `--private-key` / `--sender`.
    function run() external returns (Deployment memory d) {
        vm.startBroadcast();
        d = _deploy(true);
        vm.stopBroadcast();
    }

    /// @notice Same logic without broadcasting or writing the record, for `contracts/test/Deploy.t.sol`.
    function runForTest() external returns (Deployment memory d) {
        d = _deploy(false);
    }

    function _deploy(bool writeRecord) internal returns (Deployment memory d) {
        d.config = _readConfig();

        require(block.chainid == d.config.chainId, "Deploy: wrong chain for this config");
        require(d.config.poolManager.code.length > 0, "Deploy: no PoolManager at config address");
        require(d.config.quoter.code.length > 0, "Deploy: no V4Quoter at config address");
        require(d.config.poolModifyLiquidityTest.code.length > 0, "Deploy: no PoolModifyLiquidityTest");
        require(d.config.poolSwapTest.code.length > 0, "Deploy: no PoolSwapTest");
        require(d.config.create2Deployer.code.length > 0, "Deploy: no CREATE2 deployer");

        IPoolManager manager = IPoolManager(d.config.poolManager);
        IQuoter quoter = IQuoter(d.config.quoter);
        PoolModifyLiquidityTest modifyLiquidityRouter = PoolModifyLiquidityTest(d.config.poolModifyLiquidityTest);

        // 1. Demo tokens. The constructor mints to its deployer (the broadcaster when run
        //    with --broadcast, the script contract when run from a test).
        TestToken usd = new TestToken("Hook Watch USD", "hwUSD");
        TestToken eth = new TestToken("Hook Watch ETH", "hwETH");
        d.hwUSD = address(usd);
        d.hwETH = address(eth);
        d.deployer = usd.deployer();

        // 2. HookWatch router.
        d.hookWatch = address(new HookWatch(manager, quoter));

        // 3. Hooks, mined against the canonical CREATE2 deployer.
        (Currency currency0, Currency currency1) = _sort(d.hwUSD, d.hwETH);

        uint160 hookFlags = uint160(Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG);

        bytes memory disclosedArgs = abi.encode(address(manager), uint256(30));
        (d.disclosedFeeHook, d.disclosedFeeSalt) =
            HookMiner.find(hookFlags, type(DisclosedFeeHook).creationCode, disclosedArgs, d.config.create2Deployer);
        _deployCreate2(
            d.config.create2Deployer,
            d.disclosedFeeSalt,
            abi.encodePacked(type(DisclosedFeeHook).creationCode, disclosedArgs)
        );

        bytes memory dodgingArgs = abi.encode(address(manager), uint256(1800), d.config.quoter);
        (d.quoteDodgingHook, d.quoteDodgingSalt) =
            HookMiner.find(hookFlags, type(QuoteDodgingHook).creationCode, dodgingArgs, d.config.create2Deployer);
        _deployCreate2(
            d.config.create2Deployer,
            d.quoteDodgingSalt,
            abi.encodePacked(type(QuoteDodgingHook).creationCode, dodgingArgs)
        );

        // 4. Pools: initialise and seed liquidity through the canonical helper contracts.
        usd.approve(address(modifyLiquidityRouter), type(uint256).max);
        eth.approve(address(modifyLiquidityRouter), type(uint256).max);

        d.noHook = _seedPool(manager, modifyLiquidityRouter, currency0, currency1, IHooks(address(0)));
        d.disclosedFee =
            _seedPool(manager, modifyLiquidityRouter, currency0, currency1, IHooks(d.disclosedFeeHook));
        d.quoteDodging =
            _seedPool(manager, modifyLiquidityRouter, currency0, currency1, IHooks(d.quoteDodgingHook));

        // 5. Public record for every other lane.
        if (writeRecord) _writeDeploymentJson(d);

        console2.log("HookWatch", d.hookWatch);
        console2.log("hwUSD", d.hwUSD);
        console2.log("hwETH", d.hwETH);
        console2.log("DisclosedFeeHook", d.disclosedFeeHook);
        console2.log("QuoteDodgingHook", d.quoteDodgingHook);
    }

    // ------------------------------------------------------------------ config

    function _readConfig() internal view returns (Config memory c) {
        string memory json = vm.readFile(CONFIG_PATH);
        c.chainId = vm.parseJsonUint(json, ".chainId");
        c.poolManager = vm.parseJsonAddress(json, ".uniswap.poolManager");
        c.quoter = vm.parseJsonAddress(json, ".uniswap.v4Quoter");
        c.poolSwapTest = vm.parseJsonAddress(json, ".uniswap.poolSwapTest");
        c.poolModifyLiquidityTest = vm.parseJsonAddress(json, ".uniswap.poolModifyLiquidityTest");
        c.create2Deployer = vm.parseJsonAddress(json, ".uniswap.create2Deployer");
    }

    // ------------------------------------------------------------------- pools

    function _seedPool(
        IPoolManager manager,
        PoolModifyLiquidityTest modifyLiquidityRouter,
        Currency currency0,
        Currency currency1,
        IHooks hooks
    ) internal returns (PoolInfo memory p) {
        p.key = PoolKey(currency0, currency1, POOL_FEE, TICK_SPACING, hooks);
        p.id = p.key.toId();

        manager.initialize(p.key, SQRT_PRICE_1_1);
        modifyLiquidityRouter.modifyLiquidity(
            p.key,
            IPoolManager.ModifyLiquidityParams({
                tickLower: TICK_LOWER,
                tickUpper: TICK_UPPER,
                liquidityDelta: int256(LIQUIDITY),
                salt: bytes32(0)
            }),
            ""
        );
    }

    function _sort(address a, address b) internal pure returns (Currency c0, Currency c1) {
        (c0, c1) = a < b ? (Currency.wrap(a), Currency.wrap(b)) : (Currency.wrap(b), Currency.wrap(a));
    }

    // ------------------------------------------------------------------- hooks

    /// @dev The canonical deterministic deployment proxy takes calldata = salt ++ initcode.
    function _deployCreate2(address deployer, bytes32 salt, bytes memory initCode) internal returns (address hook) {
        (bool ok, bytes memory ret) = deployer.call(abi.encodePacked(salt, initCode));
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 0x20), mload(ret))
            }
        }
        hook = HookMiner.computeAddress(deployer, salt, keccak256(initCode));
        require(hook.code.length > 0, "Deploy: CREATE2 hook deployment failed");
    }

    // -------------------------------------------------------------------- json

    function _writeDeploymentJson(Deployment memory d) internal {
        string memory path = string.concat("deployments/", vm.toString(d.config.chainId), ".json");
        string memory out = string.concat(
            "{\n",
            '  "chainId": ',
            vm.toString(d.config.chainId),
            ",\n",
            '  "deployBlock": ',
            vm.toString(block.number),
            ",\n",
            '  "deployer": "',
            vm.toString(d.deployer),
            '",\n',
            '  "config": "',
            CONFIG_PATH,
            '",\n',
            '  "uniswap": ',
            _uniswapJson(d.config),
            ",\n",
            '  "tokens": ',
            _tokensJson(d),
            ",\n",
            '  "hookWatch": "',
            vm.toString(d.hookWatch),
            '",\n',
            '  "hooks": ',
            _hooksJson(d),
            ",\n",
            '  "pools": {\n',
            '    "noHook": ',
            _poolJson(d.noHook),
            ",\n",
            '    "disclosedFee": ',
            _poolJson(d.disclosedFee),
            ",\n",
            '    "quoteDodging": ',
            _poolJson(d.quoteDodging),
            "\n",
            "  }\n",
            "}\n"
        );

        vm.writeFile(path, out);
        console2.log("wrote", path);
    }

    function _uniswapJson(Config memory c) internal view returns (string memory) {
        return string.concat(
            '{ "poolManager": "',
            vm.toString(c.poolManager),
            '", "v4Quoter": "',
            vm.toString(c.quoter),
            '", "poolSwapTest": "',
            vm.toString(c.poolSwapTest),
            '", "poolModifyLiquidityTest": "',
            vm.toString(c.poolModifyLiquidityTest),
            '", "create2Deployer": "',
            vm.toString(c.create2Deployer),
            '" }'
        );
    }

    function _tokensJson(Deployment memory d) internal view returns (string memory) {
        return string.concat(
            '{ "hwUSD": "', vm.toString(d.hwUSD), '", "hwETH": "', vm.toString(d.hwETH), '" }'
        );
    }

    function _hooksJson(Deployment memory d) internal view returns (string memory) {
        return string.concat(
            "{\n",
            '    "disclosedFeeHook": { "address": "',
            vm.toString(d.disclosedFeeHook),
            '", "bps": 30, "salt": "',
            vm.toString(d.disclosedFeeSalt),
            '" },\n',
            '    "quoteDodgingHook": { "address": "',
            vm.toString(d.quoteDodgingHook),
            '", "bps": 1800, "salt": "',
            vm.toString(d.quoteDodgingSalt),
            '" }\n',
            "  }"
        );
    }

    function _poolJson(PoolInfo memory p) internal view returns (string memory) {
        return string.concat(
            '{ "currency0": "',
            vm.toString(Currency.unwrap(p.key.currency0)),
            '", "currency1": "',
            vm.toString(Currency.unwrap(p.key.currency1)),
            '", "fee": ',
            vm.toString(uint256(p.key.fee)),
            ', "tickSpacing": ',
            vm.toString(int256(p.key.tickSpacing)),
            ', "hooks": "',
            vm.toString(address(p.key.hooks)),
            '", "poolId": "',
            vm.toString(PoolId.unwrap(p.id)),
            '", "sqrtPriceX96": "',
            vm.toString(uint256(SQRT_PRICE_1_1)),
            '" }'
        );
    }
}
