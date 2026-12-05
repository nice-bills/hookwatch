// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IHookWatch} from "./interfaces/IHookWatch.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IQuoter} from "v4-periphery/src/interfaces/IQuoter.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {CurrencySettler} from "v4-core/test/utils/CurrencySettler.sol";
import {ERC20} from "solmate/src/tokens/ERC20.sol";
import {SafeTransferLib} from "solmate/src/utils/SafeTransferLib.sol";

/// @title Hook Watch
/// @notice A Uniswap v4 swap router that proves, in the same transaction, whether a hooked pool paid what
/// the canonical V4Quoter promised at identical pre-swap state.
/// @dev Exact-input only. The input is pulled first, then the quote runs before the PoolManager lock, so no
/// external code (such as a malicious input token) can run between the quote and the swap. `settled` is read from the BalanceDelta returned to this router by
/// `PoolManager.swap`; it is never derived from token balance changes, so fee-on-transfer tokens cannot
/// fabricate a shortfall.
contract HookWatch is IHookWatch {
    using PoolIdLibrary for PoolKey;
    using CurrencySettler for Currency;

    IPoolManager public immutable manager;
    IQuoter public immutable quoter;

    mapping(address hook => HookRecord) private _records;
    mapping(address hook => bool) private _seen;
    address[] private _hooksSeen;
    ShortfallProof[] private _proofs;

    error NotPoolManager();
    error NativeInputUnsupported();
    error TransferFailed();
    error Reentrancy();

    /// @dev Transient-storage reentrancy lock slot.
    bytes32 private constant LOCK_SLOT = keccak256("hookwatch.lock");

    modifier nonReentrant() {
        bytes32 slot = LOCK_SLOT;
        uint256 locked;
        assembly ("memory-safe") {
            locked := tload(slot)
        }
        if (locked != 0) revert Reentrancy();
        assembly ("memory-safe") {
            tstore(slot, 1)
        }
        _;
        assembly ("memory-safe") {
            tstore(slot, 0)
        }
    }

    constructor(IPoolManager _manager, IQuoter _quoter) {
        manager = _manager;
        quoter = _quoter;
    }

    /// @dev Accept native output forwarded from the PoolManager (native input is unsupported: this
    /// entry point is not payable).
    receive() external payable {}

    /// @inheritdoc IHookWatch
    function guardedSwap(PoolKey calldata key, bool zeroForOne, uint128 amountIn, uint256 minOut, Mode mode, bytes calldata hookData)
        external
        nonReentrant
        returns (uint256 settled)
    {
        PoolId poolId = key.toId();

        // 1. Pull the exact input first. The input token is caller-chosen and may run arbitrary code in
        //    transferFrom; doing this before the quote means it cannot move the pool between quote and swap.
        _pullInput(key, zeroForOne, amountIn);

        // 2. Canonical quote at the exact pre-swap state, before taking the PoolManager lock.
        uint256 quoted = _quote(key, zeroForOne, amountIn, hookData);

        // 3. Swap under the lock: settle the input, take the output, forward it to the trader.
        settled = abi.decode(manager.unlock(abi.encode(key, zeroForOne, amountIn, hookData, msg.sender)), (uint256));

        // 4. Verdict.
        _verdict(address(key.hooks), poolId, zeroForOne, amountIn, quoted, settled, mode);

        // 5. Slippage guard.
        if (settled < minOut) revert MinOutNotMet(settled, minOut);

        emit GuardedSwap(address(key.hooks), poolId, msg.sender, quoted, settled, settled >= quoted);
    }

    function _quote(PoolKey calldata key, bool zeroForOne, uint128 amountIn, bytes calldata hookData)
        private
        returns (uint256 amountOut)
    {
        IQuoter.QuoteExactSingleParams memory quoteParams =
            IQuoter.QuoteExactSingleParams({poolKey: key, zeroForOne: zeroForOne, exactAmount: amountIn, hookData: hookData});
        try quoter.quoteExactInputSingle(quoteParams) returns (uint256 out, uint256) {
            amountOut = out;
        } catch {
            revert QuoteFailed();
        }
    }

    function _pullInput(PoolKey calldata key, bool zeroForOne, uint128 amountIn) private {
        Currency inputCurrency = zeroForOne ? key.currency0 : key.currency1;
        if (inputCurrency.isAddressZero()) revert NativeInputUnsupported();
        SafeTransferLib.safeTransferFrom(ERC20(Currency.unwrap(inputCurrency)), msg.sender, address(this), amountIn);
    }

    function _verdict(
        address hook,
        PoolId poolId,
        bool zeroForOne,
        uint128 amountIn,
        uint256 quoted,
        uint256 settled,
        Mode mode
    ) private {
        if (settled >= quoted) {
            if (hook != address(0)) {
                _records[hook].cleanTrades++;
                _markSeen(hook);
            }
        } else {
            if (mode == Mode.Protect) revert Shortfall(hook, quoted, settled);
            if (hook != address(0)) {
                _recordShortfall(hook, poolId, zeroForOne, amountIn, quoted, settled);
                _markSeen(hook);
            }
        }
    }

    /// @dev Only the PoolManager may drive the swap. Settles input, takes output, sends it to the trader,
    /// and reports the output amount from the swap BalanceDelta.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(manager)) revert NotPoolManager();

        (PoolKey memory key, bool zeroForOne, uint128 amountIn, bytes memory hookData, address trader) =
            abi.decode(data, (PoolKey, bool, uint128, bytes, address));

        BalanceDelta delta = manager.swap(
            key,
            IPoolManager.SwapParams({
                zeroForOne: zeroForOne,
                amountSpecified: -int256(uint256(amountIn)),
                sqrtPriceLimitX96: zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            }),
            hookData
        );

        Currency inputCurrency = zeroForOne ? key.currency0 : key.currency1;
        Currency outputCurrency = zeroForOne ? key.currency1 : key.currency0;

        int128 outDelta = zeroForOne ? delta.amount1() : delta.amount0();
        uint256 settled = outDelta > 0 ? uint256(uint128(outDelta)) : 0;

        // Pay the exact input owed to the PoolManager.
        inputCurrency.settle(manager, address(this), amountIn, false);
        // Claim the output the swap credited to this router, then hand it to the trader.
        if (settled > 0) outputCurrency.take(manager, address(this), settled, false);
        _send(outputCurrency, trader, settled);

        return abi.encode(settled);
    }

    /// @inheritdoc IHookWatch
    function record(address hook) external view returns (HookRecord memory) {
        return _records[hook];
    }

    /// @inheritdoc IHookWatch
    function isFlagged(address hook) external view returns (bool) {
        return _records[hook].shortfalls > 0;
    }

    /// @inheritdoc IHookWatch
    function proof(uint256 proofId) external view returns (ShortfallProof memory) {
        return _proofs[proofId];
    }

    /// @inheritdoc IHookWatch
    function proofCount() external view returns (uint256) {
        return _proofs.length;
    }

    /// @inheritdoc IHookWatch
    function hooksSeen() external view returns (address[] memory) {
        return _hooksSeen;
    }

    function _markSeen(address hook) private {
        if (!_seen[hook]) {
            _seen[hook] = true;
            _hooksSeen.push(hook);
        }
    }

    function _recordShortfall(
        address hook,
        PoolId poolId,
        bool zeroForOne,
        uint128 amountIn,
        uint256 quoted,
        uint256 settled
    ) private {
        HookRecord storage r = _records[hook];
        r.shortfalls++;
        r.lastShortfallBlock = uint64(block.number);

        uint256 gapBps = quoted == 0 ? 0 : (quoted - settled) * 10_000 / quoted;
        if (gapBps > r.worstGapBps) r.worstGapBps = gapBps;

        uint256 proofId = _proofs.length;
        _proofs.push(
            ShortfallProof({
                hook: hook,
                poolId: poolId,
                trader: msg.sender,
                zeroForOne: zeroForOne,
                amountIn: amountIn,
                quoted: quoted,
                settled: settled,
                blockNumber: uint64(block.number)
            })
        );

        emit ShortfallRecorded(proofId, hook, poolId, gapBps);
    }

    function _send(Currency currency, address to, uint256 amount) private {
        if (amount == 0) return;
        if (currency.isAddressZero()) {
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert TransferFailed();
        } else {
            SafeTransferLib.safeTransfer(ERC20(Currency.unwrap(currency)), to, amount);
        }
    }
}
