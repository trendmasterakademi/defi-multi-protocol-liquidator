// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "../interfaces/ILiquidationProtocols.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

contract MockLendingPool is IAaveLendingPool {
    using SafeERC20 for IERC20;

    uint256 public bonusPercent = 10; // 10% liquidation bonus

    function setBonusPercent(uint256 _bonus) external {
        bonusPercent = _bonus;
    }

    function liquidationCall(
        address collateralAsset,
        address debtAsset,
        address /* user */,
        uint256 debtToCover,
        bool /* receiveAToken */
    ) external override {
        // Pull debt from caller
        IERC20(debtAsset).safeTransferFrom(msg.sender, address(this), debtToCover);

        // Calculate seized collateral value (e.g. debtToCover * (100 + bonus) / 100)
        // Here we simulate 1:1 base price with 10% bonus
        uint256 collateralToSeize = (debtToCover * (100 + bonusPercent)) / 100;

        IERC20(collateralAsset).safeTransfer(msg.sender, collateralToSeize);
    }
}

contract MockSwapRouter is ISwapRouter {
    using SafeERC20 for IERC20;

    function exactInputSingle(ExactInputSingleParams calldata params)
        external
        payable
        override
        returns (uint256 amountOut)
    {
        IERC20(params.tokenIn).safeTransferFrom(msg.sender, address(this), params.amountIn);

        // 1:1 swap output
        amountOut = params.amountIn;
        IERC20(params.tokenOut).safeTransfer(params.recipient, amountOut);
    }
}
