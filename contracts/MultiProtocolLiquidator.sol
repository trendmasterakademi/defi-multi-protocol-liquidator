// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/access/Ownable2Step.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "./interfaces/IBalancerVault.sol";
import "./interfaces/ILiquidationProtocols.sol";

/**
 * @title MultiProtocolLiquidator v2
 * @author algoteknik
 * @notice Production-Grade Multi-Protocol Flash-Loan & Zero-Fee Flash-Collateral Liquidation Engine
 * @dev Liquidates underwater borrowers across:
 *      - ProtocolType.AAVE_RADIANT (0): Aave v3 & Radiant Capital v2 (via Balancer v2 0% Flash Loan)
 *      - ProtocolType.MOONWELL_COMPOUND (1): Moonwell & Compound v2 (via Balancer v2 0% Flash Loan)
 *      - ProtocolType.MORPHO_BLUE (2): Morpho Blue Singleton 0-Fee Flash-Collateral Callback (onMorphoLiquidate)
 *        with EIP-1153 Transient Lock, Stale-Share/Collateral Auto-Capping, and Single/Multi-Hop Cross-DEX Swaps.
 * @custom:link https://www.mql5.com/en/users/bugraky123
 */
contract MultiProtocolLiquidator is IFlashLoanRecipient, IMorphoLiquidateCallback, Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint160 private constant MIN_SQRT_RATIO_PLUS_ONE = 4295128740;
    uint160 private constant MAX_SQRT_RATIO_MINUS_ONE = 1461446703485210103287273052203988822378723970341;

    // EIP-1153 Transient Storage Slots (Cancun)
    uint256 private constant TSLOT_MORPHO_LOCK   = 0x11;
    uint256 private constant TSLOT_SWAP_POOL     = 0x12;
    uint256 private constant TSLOT_MORPHO_PROFIT = 0x13;

    address private constant BASE_SWAP_ROUTER_02     = 0x2626664c2603336E57B271c5C0b26F421741e481;
    address private constant PANCAKE_V3_SMART_ROUTER = 0x1b81D678ffb9C0263b24A97847620C99d213eB14;

    enum ProtocolType {
        AAVE_RADIANT,      // 0: Aave v3 & Radiant Capital v2
        MOONWELL_COMPOUND, // 1: Moonwell & Compound v2
        MORPHO_BLUE        // 2: Morpho Blue Singleton (onMorphoLiquidate)
    }

    struct LiquidationParams {
        ProtocolType protocolType;
        address poolOrMToken;        // LendingPool address or borrowed mToken
        address mTokenCollateral;    // Moonwell collateral mToken (if Moonwell)
        address borrower;            // Insolvent borrower address
        address collateralAsset;     // Underlying collateral token (WETH, WBTC, ARB, cbETH)
        address debtAsset;           // Underlying debt token to repay (USDC, USDT, WETH)
        uint256 debtToCover;         // Amount of debt to liquidate (or repaidShares for Morpho)
        address swapRouter;          // Uniswap v3 SwapRouter, SwapRouter02, or UniV4WooFiHub
        uint24 swapPoolFee;          // 25, 100, 500, 501, 2500, 3000 (or 0 if swapRouter is direct pool)
        uint256 minNetProfit;        // Minimum acceptable net profit in debtAsset
    }

    struct MorphoCallbackData {
        address loanToken;
        address collateralToken;
        address swapRouter1;
        uint24 swapFee1;
        address bridgeToken;         // address(0) for single-hop, or WETH/USDC for 2-hop
        address swapRouter2;         // 2nd hop router when bridgeToken != address(0)
        uint24 swapFee2;             // 2nd hop fee when bridgeToken != address(0)
        uint256 minNetProfit;
    }

    struct MorphoLiquidationParams {
        MarketParams marketParams;
        address borrower;
        uint256 seizedAssets;        // Exactly one of seizedAssets or repaidShares must be > 0
        uint256 repaidShares;
        address swapRouter1;
        uint24 swapFee1;
        address bridgeToken;         // address(0) for direct single-hop swap
        address swapRouter2;
        uint24 swapFee2;
        uint256 minNetProfit;
    }

    IBalancerVault public immutable vault;
    address public immutable morpho;
    address public immutable v4WooFiHub;

    event LiquidationExecuted(
        ProtocolType indexed protocolType,
        address indexed borrower,
        address collateralAsset,
        address debtAsset,
        uint256 debtCovered,
        uint256 netProfit
    );

    event TokensRescued(address indexed token, address indexed to, uint256 amount);

    constructor(address _vault, address _owner) Ownable(_owner) {
        require(_vault != address(0), "Invalid Vault");
        vault = IBalancerVault(_vault);

        if (block.chainid == 8453) {
            morpho = 0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb;
            v4WooFiHub = 0xA34a223af708e2c670D9a14CfF68B89cc31E7237;
        } else if (block.chainid == 42161) {
            morpho = 0x6c247b1F6182318877311737BaC0844bAa518F5e;
            v4WooFiHub = 0xD2BD2fbe5A35DFe1143f5c941882F001EffD65E4;
        } else if (block.chainid == 137) {
            morpho = 0x1bF0c2541F820E775182832f06c0B7Fc27A25f67;
            v4WooFiHub = 0x2e3168A7d1b083D5Cd91EC0AA00c3bcB2d0090Bb;
        } else if (block.chainid == 10) {
            morpho = 0xce95AfbB8EA029495c66020883F87aaE8864AF92;
            v4WooFiHub = 0xD195846320dDa37a58375e1BcD85C5c394D6f3cf;
        } else {
            morpho = address(0);
            v4WooFiHub = address(0);
        }
    }

    receive() external payable {}

    // =========================================================================
    // 1. AAVE V3 / RADIANT / MOONWELL FLASH-LOAN LIQUIDATION
    // =========================================================================
    function executeLiquidation(LiquidationParams calldata params)
        external
        onlyOwner
        nonReentrant
    {
        require(params.borrower != address(0), "Invalid borrower");
        require(params.debtToCover > 0, "Zero debt to cover");

        IERC20[] memory tokens = new IERC20[](1);
        tokens[0] = IERC20(params.debtAsset);

        uint256[] memory amounts = new uint256[](1);
        amounts[0] = params.debtToCover;

        bytes memory userData = abi.encode(params);

        vault.flashLoan(this, tokens, amounts, userData);
    }

    function receiveFlashLoan(
        IERC20[] memory tokens,
        uint256[] memory amounts,
        uint256[] memory feeAmounts,
        bytes memory userData
    ) external override {
        require(msg.sender == address(vault), "Caller must be Balancer Vault");

        LiquidationParams memory params = abi.decode(userData, (LiquidationParams));
        uint256 loanAmount = amounts[0];
        uint256 totalDebt = loanAmount + feeAmounts[0];

        // 1. LIQUIDATE: Pay off borrower's debt and seize collateral
        if (params.protocolType == ProtocolType.AAVE_RADIANT) {
            IERC20(params.debtAsset).forceApprove(params.poolOrMToken, params.debtToCover);

            IAaveLendingPool(params.poolOrMToken).liquidationCall(
                params.collateralAsset,
                params.debtAsset,
                params.borrower,
                params.debtToCover,
                false
            );
        } else if (params.protocolType == ProtocolType.MOONWELL_COMPOUND) {
            IERC20(params.debtAsset).forceApprove(params.poolOrMToken, params.debtToCover);

            IMoonwellToken(params.poolOrMToken).liquidateBorrow(
                params.borrower,
                params.debtToCover,
                params.mTokenCollateral
            );

            uint256 mTokenBal = IERC20(params.mTokenCollateral).balanceOf(address(this));
            if (mTokenBal > 0) {
                IMoonwellToken(params.mTokenCollateral).redeem(mTokenBal);
            }
        } else {
            revert("Use executeMorphoLiquidation for MORPHO_BLUE");
        }

        // 2. SWAP SEIZED COLLATERAL TO DEBT ASSET
        uint256 seizedCollateral = IERC20(params.collateralAsset).balanceOf(address(this));
        require(seizedCollateral > 0, "No collateral seized");

        _executeDexSwap(
            params.collateralAsset,
            params.debtAsset,
            seizedCollateral,
            params.swapRouter,
            params.swapPoolFee
        );

        // 3. REPAY FLASH LOAN TO BALANCER VAULT
        tokens[0].safeTransfer(address(vault), totalDebt);

        // 4. VERIFY NET PROFIT
        uint256 finalBalance = IERC20(params.debtAsset).balanceOf(address(this));
        require(
            finalBalance >= params.minNetProfit,
            "MultiLiquidator: Insufficient liquidation profit, reverting"
        );

        // 5. DELIVER 100% NET PROFIT TO OWNER
        IERC20(params.debtAsset).safeTransfer(owner(), finalBalance);

        emit LiquidationExecuted(
            params.protocolType,
            params.borrower,
            params.collateralAsset,
            params.debtAsset,
            params.debtToCover,
            finalBalance
        );
    }

    // =========================================================================
    // 2. MORPHO BLUE ZERO-FEE FLASH-COLLATERAL LIQUIDATION (v2)
    // =========================================================================
    function executeMorphoLiquidation(MorphoLiquidationParams calldata mParams)
        external
        onlyOwner
        nonReentrant
        returns (uint256 seizedAssetsOut, uint256 repaidAssetsOut)
    {
        require(morpho != address(0), "Morpho not supported on chain");
        require(mParams.borrower != address(0), "Invalid borrower");

        // Compute canonical Morpho Blue marketId = keccak256(abi.encode(marketParams))
        bytes32 marketId = keccak256(abi.encode(mParams.marketParams));

        // Stale-Share / Revert Protection: Read live on-chain borrowShares & collateral
        (, uint128 actualBorrowShares, uint128 actualCollateral) = IMorpho(morpho).position(
            marketId,
            mParams.borrower
        );
        require(actualBorrowShares > 0 && actualCollateral > 0, "NO_ACTIVE_MORPHO_POSITION");

        // Morpho Blue requires EXACTLY ONE of seizedAssets or repaidShares to be non-zero
        uint256 safeSeizedAssets = 0;
        uint256 safeRepaidShares = 0;

        if (mParams.repaidShares > 0) {
            safeRepaidShares = mParams.repaidShares > uint256(actualBorrowShares)
                ? uint256(actualBorrowShares)
                : mParams.repaidShares;
        } else if (mParams.seizedAssets > 0) {
            safeSeizedAssets = mParams.seizedAssets > uint256(actualCollateral)
                ? uint256(actualCollateral)
                : mParams.seizedAssets;
        } else {
            safeRepaidShares = uint256(actualBorrowShares);
        }

        require(
            (safeSeizedAssets > 0 && safeRepaidShares == 0) ||
                (safeRepaidShares > 0 && safeSeizedAssets == 0),
            "INVALID_MORPHO_LIQ_ARGS"
        );

        bytes memory cbData = abi.encode(
            MorphoCallbackData({
                loanToken: mParams.marketParams.loanToken,
                collateralToken: mParams.marketParams.collateralToken,
                swapRouter1: mParams.swapRouter1,
                swapFee1: mParams.swapFee1,
                bridgeToken: mParams.bridgeToken,
                swapRouter2: mParams.swapRouter2,
                swapFee2: mParams.swapFee2,
                minNetProfit: mParams.minNetProfit
            })
        );

        // Activate EIP-1153 Transient Lock before invoking Morpho Singleton
        assembly {
            if tload(TSLOT_MORPHO_LOCK) {
                revert(0, 0)
            }
            tstore(TSLOT_MORPHO_LOCK, 1)
            tstore(TSLOT_MORPHO_PROFIT, 0)
        }

        (seizedAssetsOut, repaidAssetsOut) = IMorpho(morpho).liquidate(
            mParams.marketParams,
            mParams.borrower,
            safeSeizedAssets,
            safeRepaidShares,
            cbData
        );

        uint256 recordedProfit;
        assembly {
            recordedProfit := tload(TSLOT_MORPHO_PROFIT)
            tstore(TSLOT_MORPHO_LOCK, 0)
            tstore(TSLOT_MORPHO_PROFIT, 0)
        }

        emit LiquidationExecuted(
            ProtocolType.MORPHO_BLUE,
            mParams.borrower,
            mParams.marketParams.collateralToken,
            mParams.marketParams.loanToken,
            repaidAssetsOut,
            recordedProfit
        );
    }

    /**
     * @notice Morpho Blue Zero-Fee Flash-Collateral Callback
     * @dev Morpho sends seized collateral to this contract BEFORE calling onMorphoLiquidate,
     *      and pulls `repaidAssets` of `loanToken` via `transferFrom` immediately after return.
     */
    function onMorphoLiquidate(uint256 repaidAssets, bytes calldata data) external override {
        require(msg.sender == morpho && morpho != address(0), "UNAUTHORIZED_MORPHO");

        uint256 lockActive;
        assembly {
            lockActive := tload(TSLOT_MORPHO_LOCK)
        }
        require(lockActive == 1, "MORPHO_TRANSIENT_LOCK_INACTIVE");

        MorphoCallbackData memory cb = abi.decode(data, (MorphoCallbackData));

        uint256 seizedCollateral = IERC20(cb.collateralToken).balanceOf(address(this));
        require(seizedCollateral > 0, "NO_MORPHO_COLLATERAL_SEIZED");

        // Swap seized collateral -> loanToken (single-hop or 2-hop via bridgeToken)
        if (cb.bridgeToken == address(0) || cb.bridgeToken == cb.loanToken || cb.bridgeToken == cb.collateralToken) {
            _executeDexSwap(cb.collateralToken, cb.loanToken, seizedCollateral, cb.swapRouter1, cb.swapFee1);
        } else {
            uint256 bridgeOut = _executeDexSwap(
                cb.collateralToken,
                cb.bridgeToken,
                seizedCollateral,
                cb.swapRouter1,
                cb.swapFee1
            );
            require(bridgeOut > 0, "ZERO_BRIDGE_SWAP_OUT");
            address router2 = cb.swapRouter2 != address(0) ? cb.swapRouter2 : cb.swapRouter1;
            uint24 fee2 = cb.swapFee2 != 0 ? cb.swapFee2 : cb.swapFee1;
            _executeDexSwap(cb.bridgeToken, cb.loanToken, bridgeOut, router2, fee2);
        }

        uint256 finalLoanBal = IERC20(cb.loanToken).balanceOf(address(this));
        require(finalLoanBal >= repaidAssets + cb.minNetProfit, "INSUFFICIENT_LIQ_PROFIT");

        // Approve Morpho Singleton to pull repaidAssets upon callback completion
        IERC20(cb.loanToken).forceApprove(msg.sender, repaidAssets);

        // Transfer net profit to owner
        uint256 netProfit = finalLoanBal - repaidAssets;
        if (netProfit > 0) {
            IERC20(cb.loanToken).safeTransfer(owner(), netProfit);
        }

        assembly {
            tstore(TSLOT_MORPHO_PROFIT, netProfit)
        }
    }

    // =========================================================================
    // 3. UNIVERSAL CROSS-DEX SWAP ROUTING (UniV3, SwapRouter02, CakeV3, UniV4WooFiHub, Direct Pool)
    // =========================================================================
    function _executeDexSwap(
        address tokenIn,
        address tokenOut,
        uint256 amountIn,
        address swapRouter,
        uint24 swapPoolFee
    ) internal returns (uint256 amountOut) {
        uint256 balBefore = IERC20(tokenOut).balanceOf(address(this));

        if (swapPoolFee == 0 || (v4WooFiHub != address(0) && swapRouter == v4WooFiHub)) {
            address pool = swapPoolFee == 0
                ? swapRouter
                : IUniV4WooFiHub(swapRouter).getPool(tokenIn, tokenOut, swapPoolFee);
            require(pool != address(0), "VIRTUAL_OR_DIRECT_POOL_NOT_FOUND");
            _swapDirectPool(pool, tokenIn, tokenOut, amountIn);
        } else if (swapRouter == BASE_SWAP_ROUTER_02 || swapRouter == PANCAKE_V3_SMART_ROUTER) {
            IERC20(tokenIn).forceApprove(swapRouter, amountIn);
            ISwapRouter02.ExactInputSingleParams memory swapParams02 = ISwapRouter02.ExactInputSingleParams({
                tokenIn: tokenIn,
                tokenOut: tokenOut,
                fee: swapPoolFee,
                recipient: address(this),
                amountIn: amountIn,
                amountOutMinimum: 0,
                sqrtPriceLimitX96: 0
            });
            ISwapRouter02(swapRouter).exactInputSingle(swapParams02);
        } else {
            IERC20(tokenIn).forceApprove(swapRouter, amountIn);
            ISwapRouter.ExactInputSingleParams memory swapParams = ISwapRouter.ExactInputSingleParams({
                tokenIn: tokenIn,
                tokenOut: tokenOut,
                fee: swapPoolFee,
                recipient: address(this),
                deadline: block.timestamp + 300,
                amountIn: amountIn,
                amountOutMinimum: 0,
                sqrtPriceLimitX96: 0
            });
            ISwapRouter(swapRouter).exactInputSingle(swapParams);
        }

        uint256 balAfter = IERC20(tokenOut).balanceOf(address(this));
        require(balAfter > balBefore, "ZERO_DEX_SWAP_OUTPUT");
        amountOut = balAfter - balBefore;
    }

    function _swapDirectPool(
        address pool,
        address tokenIn,
        address tokenOut,
        uint256 amountIn
    ) internal {
        bool zeroForOne = tokenIn < tokenOut;
        uint160 limit = zeroForOne ? MIN_SQRT_RATIO_PLUS_ONE : MAX_SQRT_RATIO_MINUS_ONE;

        assembly {
            tstore(TSLOT_SWAP_POOL, pool)
        }

        // 64-byte payload satisfies both UniV4VirtualPool and WooFiVirtualPool (data.length == 64)
        IDirectV3Pool(pool).swap(
            address(this),
            zeroForOne,
            int256(amountIn),
            limit,
            abi.encode(tokenIn, pool)
        );

        assembly {
            tstore(TSLOT_SWAP_POOL, 0)
        }
    }

    function _handlePoolSwapCallback(
        int256 amount0Delta,
        int256 amount1Delta,
        bytes calldata data
    ) internal {
        address expectedPool;
        assembly {
            expectedPool := tload(TSLOT_SWAP_POOL)
        }
        require(msg.sender == expectedPool && expectedPool != address(0), "UNAUTHORIZED_SWAP_POOL");

        (address tokenIn, ) = abi.decode(data, (address, address));
        uint256 amountToPay = amount0Delta > 0 ? uint256(amount0Delta) : uint256(amount1Delta);
        IERC20(tokenIn).safeTransfer(msg.sender, amountToPay);
    }

    function uniswapV3SwapCallback(
        int256 amount0Delta,
        int256 amount1Delta,
        bytes calldata data
    ) external {
        _handlePoolSwapCallback(amount0Delta, amount1Delta, data);
    }

    function algebraSwapCallback(
        int256 amount0Delta,
        int256 amount1Delta,
        bytes calldata data
    ) external {
        _handlePoolSwapCallback(amount0Delta, amount1Delta, data);
    }

    function pancakeV3SwapCallback(
        int256 amount0Delta,
        int256 amount1Delta,
        bytes calldata data
    ) external {
        _handlePoolSwapCallback(amount0Delta, amount1Delta, data);
    }

    function rescueTokens(address token, uint256 amount) external onlyOwner nonReentrant {
        IERC20(token).safeTransfer(owner(), amount);
        emit TokensRescued(token, owner(), amount);
    }

    function rescueETH() external onlyOwner nonReentrant {
        uint256 balance = address(this).balance;
        (bool sent, ) = owner().call{value: balance}("");
        require(sent, "ETH transfer failed");
    }
}
