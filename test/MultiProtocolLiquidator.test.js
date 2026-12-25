const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("MultiProtocolLiquidator - Radiant, Moonwell, Aave & Compound", function () {
  let owner, borrower, attacker;
  let usdc, weth;
  let vault;
  let lendingPool;
  let swapRouter;
  let liquidator;

  const DEBT_AMOUNT = ethers.parseUnits("10000", 6); // 10,000 USDC debt
  const MIN_PROFIT = ethers.parseUnits("100", 6);    // $100 min profit

  beforeEach(async function () {
    [owner, borrower, attacker] = await ethers.getSigners();

    // 1. Deploy Tokens
    const MockERC20 = await ethers.getContractFactory("MockERC20");
    usdc = await MockERC20.deploy("USD Coin", "USDC", 6);
    await usdc.waitForDeployment();
    weth = await MockERC20.deploy("Wrapped Ether", "WETH", 18);
    await weth.waitForDeployment();

    // 2. Deploy Mock Balancer Vault
    const MockVault = await ethers.getContractFactory("MockBalancerVault");
    vault = await MockVault.deploy();
    await vault.waitForDeployment();
    await usdc.mint(await vault.getAddress(), ethers.parseUnits("1000000", 6));

    // 3. Deploy Mock Lending Pool & Swap Router
    const MockPool = await ethers.getContractFactory("MockLendingPool");
    lendingPool = await MockPool.deploy();
    await lendingPool.waitForDeployment();
    await weth.mint(await lendingPool.getAddress(), ethers.parseEther("1000"));

    const MockRouter = await ethers.getContractFactory("MockSwapRouter");
    swapRouter = await MockRouter.deploy();
    await swapRouter.waitForDeployment();
    await usdc.mint(await swapRouter.getAddress(), ethers.parseUnits("1000000", 6));

    // 4. Deploy MultiProtocolLiquidator
    const Liquidator = await ethers.getContractFactory("MultiProtocolLiquidator");
    liquidator = await Liquidator.deploy(await vault.getAddress(), owner.address);
    await liquidator.waitForDeployment();
  });

  describe("1. Profitable Flash Loan Liquidation (10% Bonus)", function () {
    it("Should borrow 10,000 USDC, liquidate borrower, seize 11,000 collateral, swap, repay loan, and forward 1,000 USDC profit to owner", async function () {
      const ownerBalanceBefore = await usdc.balanceOf(owner.address);

      const params = {
        protocolType: 0, // AAVE_RADIANT
        poolOrMToken: await lendingPool.getAddress(),
        mTokenCollateral: ethers.ZeroAddress,
        borrower: borrower.address,
        collateralAsset: await weth.getAddress(),
        debtAsset: await usdc.getAddress(),
        debtToCover: DEBT_AMOUNT,
        swapRouter: await swapRouter.getAddress(),
        swapPoolFee: 500,
        minNetProfit: MIN_PROFIT,
      };

      const tx = await liquidator.connect(owner).executeLiquidation(params);
      await tx.wait();

      const ownerBalanceAfter = await usdc.balanceOf(owner.address);
      const profit = ownerBalanceAfter - ownerBalanceBefore;

      console.log(`\n  💰 Realized Liquidation Net Profit to Owner: ${ethers.formatUnits(profit, 6)} USDC`);
      // 10% bonus on 10,000 USDC = 1,000 USDC
      expect(profit).to.equal(ethers.parseUnits("1000", 6));

      // Contract balance is 0 dust
      expect(await usdc.balanceOf(await liquidator.getAddress())).to.equal(0);
    });
  });

  describe("2. Zero-Loss Revert Guard", function () {
    it("Should revert if liquidation bonus is less than minNetProfit", async function () {
      // Set pool bonus to 0% (no profit)
      await lendingPool.setBonusPercent(0);

      const params = {
        protocolType: 0,
        poolOrMToken: await lendingPool.getAddress(),
        mTokenCollateral: ethers.ZeroAddress,
        borrower: borrower.address,
        collateralAsset: await weth.getAddress(),
        debtAsset: await usdc.getAddress(),
        debtToCover: DEBT_AMOUNT,
        swapRouter: await swapRouter.getAddress(),
        swapPoolFee: 500,
        minNetProfit: MIN_PROFIT,
      };

      await expect(
        liquidator.connect(owner).executeLiquidation(params)
      ).to.be.revertedWith("MultiLiquidator: Insufficient liquidation profit, reverting");
    });
  });

  describe("3. Security & Access Control", function () {
    it("Should reject execution from non-owner", async function () {
      const params = {
        protocolType: 0,
        poolOrMToken: await lendingPool.getAddress(),
        mTokenCollateral: ethers.ZeroAddress,
        borrower: borrower.address,
        collateralAsset: await weth.getAddress(),
        debtAsset: await usdc.getAddress(),
        debtToCover: DEBT_AMOUNT,
        swapRouter: await swapRouter.getAddress(),
        swapPoolFee: 500,
        minNetProfit: MIN_PROFIT,
      };

      await expect(
        liquidator.connect(attacker).executeLiquidation(params)
      ).to.be.revertedWithCustomError(liquidator, "OwnableUnauthorizedAccount");
    });
  });
});
