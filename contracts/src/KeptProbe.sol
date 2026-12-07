// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title KeptProbe
/// @notice Sigil Kept's sell test. It is never deployed: Kept places its code at an unused address inside a
///         read-only eth_call (a state override), gives that address a little ETH there, and asks it to buy a
///         token on its own pool, pass half of it to another wallet, and sell the rest back. Nothing is sent
///         on chain; the answer shows whether a holder can sell, and what the token takes on a buy, a plain
///         transfer and a sell.
/// @dev Works on Uniswap v2 pairs, v3 pools and v4 pools whose other side is ETH or WETH. Each step runs as an
///      external self-call so a revert in one is caught and reported instead of ending the test.
contract KeptProbe {
    struct Venue {
        /// @dev 2, 3 or 4: the Uniswap version.
        uint8 kind;
        /// @dev The v2 pair, the v3 pool, or the v4 PoolManager.
        address pool;
        address token;
        address weth;
        uint256 ethIn;
        /// @dev The v4 pool's key (currency0 is address(0) for native ETH); unused for v2 and v3.
        address c0;
        address c1;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
    }

    struct Result {
        /// @dev 0 every step went through; 1 the buy reverted; 2 nothing came back from the buy;
        ///      3 the transfer reverted; 4 the sell reverted.
        uint8 stage;
        uint256 poolSentBuy;
        uint256 bought;
        uint256 transferSent;
        uint256 transferReceived;
        uint256 sellSent;
        uint256 poolGotSell;
        uint256 ethBack;
        bytes reason;
    }

    struct PoolKey {
        address currency0;
        address currency1;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
    }

    struct SwapParams {
        bool zeroForOne;
        int256 amountSpecified;
        uint160 sqrtPriceLimitX96;
    }

    address internal constant RECEIVER = 0x4B657074000000000000000000000000000000B0;
    uint160 internal constant MIN_SQRT = 4295128739;
    uint160 internal constant MAX_SQRT = 1461446703485210103287273052203988822378723970342;

    /// @dev The pool a v3 callback may come from, set for the length of one swap.
    address private _pool;
    Venue private _v;

    error OnlySelf();
    error BadCaller();

    receive() external payable {}

    function probe(Venue calldata v) external returns (Result memory r) {
        _v = v;
        try this.buyStep() returns (uint256 sent, uint256 got) {
            r.poolSentBuy = sent;
            r.bought = got;
        } catch (bytes memory e) {
            r.stage = 1;
            r.reason = e;
            return r;
        }
        if (r.bought == 0) {
            r.stage = 2;
            return r;
        }
        r.transferSent = r.bought / 2;
        try this.transferStep(r.transferSent) returns (uint256 received) {
            r.transferReceived = received;
        } catch (bytes memory e) {
            r.stage = 3;
            r.reason = e;
            return r;
        }
        r.sellSent = IERC20(v.token).balanceOf(address(this));
        try this.sellStep(r.sellSent) returns (uint256 poolGot, uint256 ethOut) {
            r.poolGotSell = poolGot;
            r.ethBack = ethOut;
        } catch (bytes memory e) {
            r.stage = 4;
            r.reason = e;
        }
    }

    // ------------------------------------------------------------------ steps

    function buyStep() external returns (uint256 sent, uint256 got) {
        if (msg.sender != address(this)) revert OnlySelf();
        Venue memory v = _v;
        uint256 before = IERC20(v.token).balanceOf(address(this));
        if (v.kind == 2) sent = _v2Buy(v);
        else if (v.kind == 3) sent = _v3Swap(v, v.weth, v.ethIn, true);
        else sent = _v4(v, true, v.ethIn);
        got = IERC20(v.token).balanceOf(address(this)) - before;
    }

    function transferStep(uint256 amount) external returns (uint256 received) {
        if (msg.sender != address(this)) revert OnlySelf();
        IERC20 t = IERC20(_v.token);
        uint256 before = t.balanceOf(RECEIVER);
        _send(address(t), RECEIVER, amount);
        received = t.balanceOf(RECEIVER) - before;
    }

    function sellStep(uint256 amount) external returns (uint256 poolGot, uint256 ethOut) {
        if (msg.sender != address(this)) revert OnlySelf();
        Venue memory v = _v;
        uint256 ethBefore = address(this).balance + (v.weth == address(0) ? 0 : IERC20(v.weth).balanceOf(address(this)));
        if (v.kind == 2) poolGot = _v2Sell(v, amount);
        else if (v.kind == 3) poolGot = _v3Swap(v, v.token, amount, false);
        else poolGot = _v4(v, false, amount);
        ethOut = address(this).balance + (v.weth == address(0) ? 0 : IERC20(v.weth).balanceOf(address(this))) - ethBefore;
    }

    // ------------------------------------------------------------------ Uniswap v2

    function _v2Buy(Venue memory v) private returns (uint256 sent) {
        IWETH(v.weth).deposit{value: v.ethIn}();
        IV2Pair pair = IV2Pair(v.pool);
        bool tokenIs0 = pair.token0() == v.token;
        (uint112 r0, uint112 r1,) = pair.getReserves();
        (uint256 rIn, uint256 rOut) = tokenIs0 ? (uint256(r1), uint256(r0)) : (uint256(r0), uint256(r1));
        _send(v.weth, address(pair), v.ethIn);
        uint256 out = (_amountOut(v.ethIn, rIn, rOut) * 98) / 100;
        uint256 poolBefore = IERC20(v.token).balanceOf(address(pair));
        pair.swap(tokenIs0 ? out : 0, tokenIs0 ? 0 : out, address(this), "");
        sent = poolBefore - IERC20(v.token).balanceOf(address(pair));
    }

    function _v2Sell(Venue memory v, uint256 amount) private returns (uint256 got) {
        IV2Pair pair = IV2Pair(v.pool);
        bool tokenIs0 = pair.token0() == v.token;
        (uint112 r0, uint112 r1,) = pair.getReserves();
        (uint256 rToken, uint256 rWeth) = tokenIs0 ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));
        _send(v.token, address(pair), amount);
        got = IERC20(v.token).balanceOf(address(pair)) - rToken;
        uint256 out = (_amountOut(got, rToken, rWeth) * 98) / 100;
        pair.swap(tokenIs0 ? 0 : out, tokenIs0 ? out : 0, address(this), "");
    }

    function _amountOut(uint256 amountIn, uint256 reserveIn, uint256 reserveOut) private pure returns (uint256) {
        uint256 withFee = amountIn * 997;
        return (withFee * reserveOut) / (reserveIn * 1000 + withFee);
    }

    // ------------------------------------------------------------------ Uniswap v3

    function _v3Swap(Venue memory v, address input, uint256 amount, bool isBuy) private returns (uint256 moved) {
        if (isBuy) IWETH(v.weth).deposit{value: amount}();
        IV3Pool pool = IV3Pool(v.pool);
        bool zeroForOne = pool.token0() == input;
        uint256 tokenBefore = IERC20(v.token).balanceOf(address(pool));
        _pool = address(pool);
        pool.swap(address(this), zeroForOne, int256(amount), zeroForOne ? MIN_SQRT + 1 : MAX_SQRT - 1, "");
        _pool = address(0);
        uint256 tokenAfter = IERC20(v.token).balanceOf(address(pool));
        moved = isBuy ? tokenBefore - tokenAfter : tokenAfter - tokenBefore;
    }

    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        if (msg.sender != _pool || _pool == address(0)) revert BadCaller();
        IV3Pool pool = IV3Pool(msg.sender);
        if (amount0Delta > 0) _send(pool.token0(), msg.sender, uint256(amount0Delta));
        if (amount1Delta > 0) _send(pool.token1(), msg.sender, uint256(amount1Delta));
    }

    // ------------------------------------------------------------------ Uniswap v4

    function _v4(Venue memory v, bool isBuy, uint256 amount) private returns (uint256 moved) {
        bytes memory out = IPoolManager(v.pool).unlock(abi.encode(isBuy, amount));
        moved = abi.decode(out, (uint256));
    }

    /// @dev Pays in first (so a token that keeps part of a transfer is charged before the swap is priced),
    ///      swaps exactly what the PoolManager was credited, and takes the other side.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        Venue memory v = _v;
        if (msg.sender != v.pool) revert BadCaller();
        IPoolManager pm = IPoolManager(v.pool);
        (bool isBuy, uint256 amount) = abi.decode(data, (bool, uint256));
        address quote = v.c0 == v.token ? v.c1 : v.c0;
        address input = isBuy ? quote : v.token;
        address output = isBuy ? v.token : quote;
        uint256 credited;
        if (input == address(0)) {
            credited = pm.settle{value: amount}();
        } else {
            if (isBuy) IWETH(input).deposit{value: amount}();
            pm.sync(input);
            _send(input, address(pm), amount);
            credited = pm.settle();
        }
        bool zeroForOne = input == v.c0;
        int256 delta = pm.swap(
            PoolKey(v.c0, v.c1, v.fee, v.tickSpacing, v.hooks),
            SwapParams(zeroForOne, -int256(credited), zeroForOne ? MIN_SQRT + 1 : MAX_SQRT - 1),
            ""
        );
        int128 d = zeroForOne ? int128(delta) : int128(delta >> 128);
        uint256 outAmount = d > 0 ? uint256(uint128(d)) : 0;
        if (outAmount > 0) pm.take(output, address(this), outAmount);
        return abi.encode(isBuy ? outAmount : credited);
    }

    // ------------------------------------------------------------------ helpers

    function _send(address token, address to, uint256 amount) private {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(IERC20.transfer.selector, to, amount));
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "transfer failed");
    }
}

interface IERC20 {
    function balanceOf(address who) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
}

interface IWETH {
    function deposit() external payable;
}

interface IV2Pair {
    function token0() external view returns (address);
    function getReserves() external view returns (uint112, uint112, uint32);
    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata data) external;
}

interface IV3Pool {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data)
        external
        returns (int256, int256);
}

interface IPoolManager {
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(KeptProbe.PoolKey memory key, KeptProbe.SwapParams memory params, bytes calldata hookData) external returns (int256);
    function sync(address currency) external;
    function settle() external payable returns (uint256);
    function take(address currency, address to, uint256 amount) external;
}
