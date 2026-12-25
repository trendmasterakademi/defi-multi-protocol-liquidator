process.on("unhandledRejection", (e) => {
  if (e && e.message && !e.message.includes("429")) console.error("[WARN] UnhandledRejection:", e.message.slice(0, 120));
});
process.on("uncaughtException", (e) => {
  if (e && e.message) console.error("[WARN] UncaughtException:", e.message.slice(0, 120));
});

const { ethers } = require("ethers");
const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, ".env") });
const { LiquidationV8Engine, ANSWER_UPDATED_TOPIC } = require("./liquidation_v8_engine");
const { telemetry } = require("./telemetry_ledger");

const BASE_NETWORK = new ethers.Network("base", 8453);

const LIQUIDATOR_CONTRACT = "0xAF51c0A4fb84f824d37eaEaEaCFc6bF93bB672b9";
const AAVE_POOL_BASE = "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5";
const AAVE_DATA_PROVIDER_BASE = "0x0F43731EB8d45A581f4a36DD74F5f358bc90C73A";
const SEAMLESS_POOL_BASE = "0x8F44Fd754285aa6A2b8B9B97739B79746e0475a7";
const SEAMLESS_DATA_PROVIDER_BASE = "0x2a0979257105834789bc6b9e1b00446dfba8dfba";
const MOONWELL_COMPTROLLER = "0xfBb21d0380beE3312B33c4353c8936a0F13EF26C";
const UNISWAP_V3_ROUTER_BASE = "0x2626664c2603336E57B271c5C0b26F421741e481";

const MORPHO_BLUE_BASE = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";
const MORPHO_BRIDGES_BASE = [
  "0x4200000000000000000000000000000000000006", // WETH
  "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"  // USDC
];
const VENUES = [
  { name: "UniV4",   address: "0xA34a223af708e2c670D9a14CfF68B89cc31E7237", fees: [25, 100, 500, 501, 3000] },
  { name: "UniV3",   address: "0x2626664c2603336E57B271c5C0b26F421741e481", fees: [100, 500, 3000] },
  { name: "CakeV3",  address: "0x1b81D678ffb9C0263b24A97847620C99d213eB14", fees: [100, 500, 2500] },
  { name: "SushiV3", address: "0xFB7eF66a7e61224DD6FcD0D7d9C3be5C8B049b9f", fees: [100, 500, 3000] }
];

const MOONWELL_MTOKENS = {
  mUSDC:  { mToken: "0xEdc817A28E8B93B03976FBd4a3dDBc9f7D176c22", underlying: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6,  approxUsd: 1 },
  mWETH:  { mToken: "0x628ff693426583D9a7FB391E54366292F509D457", underlying: "0x4200000000000000000000000000000000000006", decimals: 18, approxUsd: 2450 },
  mcbETH: { mToken: "0x3bf93770f2d4a794c3d9EBEfBAeBAE2a8f09A5E5", underlying: "0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22", decimals: 18, approxUsd: 2650 }
};

const RESERVES = [
  { symbol: "WETH",   address: "0x4200000000000000000000000000000000000006", decimals: 18, approxUsd: 2450 },
  { symbol: "cbETH",  address: "0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22", decimals: 18, approxUsd: 2650 },
  { symbol: "wstETH", address: "0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452", decimals: 18, approxUsd: 2900 },
  { symbol: "weETH",  address: "0x04C0599Ae5A44757c0af6F9eC3b93da8976c150A", decimals: 18, approxUsd: 2580 },
  { symbol: "cbBTC",  address: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", decimals: 8,  approxUsd: 65000 },
  { symbol: "USDC",   address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6,  approxUsd: 1 },
  { symbol: "USDbC",  address: "0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA", decimals: 6,  approxUsd: 1 },
  { symbol: "GHO",    address: "0x6Bb7a212910682DCFdbd5BCBb3e28FB4E8da10Ee", decimals: 18, approxUsd: 1 },
  { symbol: "AERO",   address: "0x940181a94A35A4569E4529A3CDfB74e38FD98631", decimals: 18, approxUsd: 1.1 },
  { symbol: "DEGEN",  address: "0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed", decimals: 18, approxUsd: 0.008 },
  { symbol: "BRETT",  address: "0x532f27101965dd16442E59d40670FaF5eBB142E4", decimals: 18, approxUsd: 0.08 },
  { symbol: "SEAM",   address: "0x1C7a460413dD4e964f96D8dFC56E7223cE88CD85", decimals: 18, approxUsd: 1.5 },
  { symbol: "DAI",    address: "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb", decimals: 18, approxUsd: 1.0 },
  { symbol: "EURC",   address: "0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42", decimals: 6,  approxUsd: 1.08 }
];

const POOL_ABI = [
  "function getUserAccountData(address user) view returns (uint256 totalCollateralBase, uint256 totalDebtBase, uint256 availableBorrowsBase, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)",
  "event Borrow(address indexed reserve, address user, address indexed onBehalfOf, uint256 amount, uint8 interestRateMode, uint256 borrowRate, uint16 indexed referralCode)"
];

const COMPTROLLER_ABI = [
  "function getAccountLiquidity(address account) view returns (uint256 errCode, uint256 liquidity, uint256 shortfall)"
];

const MTOKEN_ABI = [
  "function borrowBalanceStored(address account) view returns (uint256)",
  "function balanceOf(address owner) view returns (uint256)"
];

const LIQUIDATOR_ABI = [
  "function executeLiquidation(tuple(uint8 protocolType, address poolOrMToken, address mTokenCollateral, address borrower, address collateralAsset, address debtAsset, uint256 debtToCover, address swapRouter, uint24 swapPoolFee, uint256 minNetProfit) params) external",
  "function executeMorphoLiquidation(tuple(tuple(address loanToken, address collateralToken, address oracle, address irm, uint256 lltv) marketParams, address borrower, uint256 seizedAssets, uint256 repaidShares, address swapRouter1, uint24 swapFee1, address bridgeToken, address swapRouter2, uint24 swapFee2, uint256 minNetProfit) mParams) external returns (uint256 seizedAssetsOut, uint256 repaidAssetsOut)",
  "function owner() view returns (address)"
];

async function resolveMoonwellPair(provider, user) {
  let bestColM = MOONWELL_MTOKENS.mWETH;
  let maxColBal = 0n;
  let bestDebtM = MOONWELL_MTOKENS.mUSDC;
  let maxDebtUsd = -1;
  let exactBorrowBal = 0n;

  for (const m of Object.values(MOONWELL_MTOKENS)) {
    try {
      const c = new ethers.Contract(m.mToken, MTOKEN_ABI, provider);
      const [mBal, bBal] = await Promise.all([c.balanceOf(user), c.borrowBalanceStored(user)]);
      if (mBal > maxColBal) {
        maxColBal = mBal;
        bestColM = m;
      }
      if (bBal > 0n) {
        const bUsd = Number(ethers.formatUnits(bBal, m.decimals)) * m.approxUsd;
        if (bUsd > maxDebtUsd) {
          maxDebtUsd = bUsd;
          bestDebtM = m;
          exactBorrowBal = bBal;
        }
      }
    } catch (e) {}
  }

  return {
    poolOrMToken: bestDebtM.mToken,
    mTokenCollateral: bestColM.mToken,
    collateralAsset: bestColM.underlying,
    debtAsset: bestDebtM.underlying,
    debtToCover: exactBorrowBal / 2n,
    maxColBal
  };
}

async function waitForTxWithTimeout(tx, timeoutMs = 45000) {
  return Promise.race([
    tx.wait(),
    new Promise((_, reject) => setTimeout(() => reject(new Error("TX_WAIT_TIMEOUT")), timeoutMs))
  ]);
}

function makeTimedProvider(url, net, timeoutMs = 6000) {
  const req = new ethers.FetchRequest(url);
  req.timeout = timeoutMs;
  return new ethers.JsonRpcProvider(req, net, { staticNetwork: net });
}

async function main() {
  console.log("==================================================");
  console.log("☠️ DYNAMIC AAVE v3 & MOONWELL LIQUIDATOR v8 (BASE | MULTICALL3 + ORACLE TRIGGER)");
  console.log("==================================================");

  const drpcKey = process.env.DRPC_API_KEY || "AlqbZnoB5E5fi8RQL5Hcl0WDNyhWyyMR8Ynmbj3Fs6u0";
  const rpcUrl = process.env.BASE_RPC_URL || `https://lb.drpc.org/ogrpc?network=base&dkey=${drpcKey}`;
  const provider = makeTimedProvider(rpcUrl, BASE_NETWORK, 6000);
  const backupProvider = makeTimedProvider("https://mainnet.base.org", BASE_NETWORK, 6000);
  const wallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider);

  const aavePool = new ethers.Contract(AAVE_POOL_BASE, POOL_ABI, provider);
  const seamlessPool = new ethers.Contract(SEAMLESS_POOL_BASE, POOL_ABI, provider);
  const poolIface = new ethers.Interface(POOL_ABI);
  const compIface = new ethers.Interface(COMPTROLLER_ABI);
  const liquidatorContract = new ethers.Contract(LIQUIDATOR_CONTRACT, LIQUIDATOR_ABI, wallet);

  const sniperProvider = makeTimedProvider(`https://lb.drpc.org/ogrpc?network=base&dkey=${drpcKey}`, BASE_NETWORK, 6000);
  const sniperLiquidator = new ethers.Contract(
    LIQUIDATOR_CONTRACT,
    LIQUIDATOR_ABI,
    new ethers.Wallet(process.env.PRIVATE_KEY, sniperProvider)
  );

  let wsProvider = null;
  try {
    const wsUrl = process.env.BASE_WS_URL || `wss://lb.drpc.org/ogws?network=base&dkey=${drpcKey}`;
    wsProvider = new ethers.WebSocketProvider(wsUrl);
  } catch (e) {
    console.warn(`[!] Base WebSocket Init Warning: ${e.message}`);
  }

  const v8Engine = new LiquidationV8Engine([provider, backupProvider, sniperProvider], 8453);
  const indexedPools = await v8Engine.indexReservePools(RESERVES, VENUES);
  const oracleFeeds = await v8Engine.discoverOracleAggregators(AAVE_POOL_BASE, RESERVES);

  let cachedNonce = null;
  let cachedFeeData = null;

  async function refreshTxMeta() {
    try {
      const [n, fd] = await Promise.all([
        provider.getTransactionCount(wallet.address, "pending"),
        provider.getFeeData(),
        sniperProvider.send("eth_chainId", []).catch(() => null)
      ]);
      cachedNonce = n;
      cachedFeeData = fd;
    } catch (e) {}
  }

  await refreshTxMeta();
  setInterval(refreshTxMeta, 10000);

  const fs = require("fs");
  const cacheFile = path.resolve(__dirname, "borrowers_base.json");
  let cached = [];
  try {
    if (fs.existsSync(cacheFile)) cached = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
  } catch (e) {}

  const borrowers = new Set(cached.map((a) => a.toLowerCase()).filter((a) => ethers.isAddress(a)));
  const activeDebtBorrowers = new Set();
  const hotBorrowers = new Set();
  const hotSeamlessBorrowers = new Set();
  const sniperBorrowers = new Set();
  const hotPlanCache = new Map();
  const hotSeamlessPlanCache = new Map();
  const badDebtMoonwell = new Set();
  let backfillCursor = 0;
  let lastOracleBlock = await provider.getBlockNumber().catch(() => 0);
  let oracleTriggers = 0;

  console.log("Bot Wallet:          ", wallet.address);
  console.log("Liquidator Contract: ", LIQUIDATOR_CONTRACT);
  console.log(`v8 Cross-DEX Pools:   ${indexedPools} Liquid V3 Pools Pre-Indexed (UniV3, CakeV3, SushiV3)`);
  console.log(`Chainlink Feeds:      ${oracleFeeds.length} On-Chain Oracle Aggregators Watched (0ms AnswerUpdated)`);
  console.log("Cached Borrowers:    ", borrowers.size);

  if (wsProvider && oracleFeeds.length > 0) {
    try {
      wsProvider.on({ address: oracleFeeds, topics: [ANSWER_UPDATED_TOPIC] }, (log) => {
        oracleTriggers++;
        triggerOracleImpulse("WebSocket");
      });
      console.log(`[+] Base WebSocket Connected: 0ms Chainlink event stream active`);
    } catch (e) {
      console.warn(`[!] Base WebSocket subscription error: ${e.message}`);
    }
  }

  function saveCache() {
    try {
      fs.writeFileSync(cacheFile, JSON.stringify(Array.from(borrowers), null, 2));
    } catch (e) {}
  }

  async function harvestBorrowers(chunks = 2) {
    try {
      const blk = await provider.getBlockNumber();
      if (backfillCursor === 0) backfillCursor = blk;
      let added = 0;

      try {
        const [aaveLogs, seamlessLogs] = await Promise.all([
          aavePool.queryFilter(aavePool.filters.Borrow(), blk - 900, blk).catch(() => []),
          seamlessPool.queryFilter(seamlessPool.filters.Borrow(), blk - 900, blk).catch(() => [])
        ]);
        for (const l of [...aaveLogs, ...seamlessLogs]) {
          if (l.args && l.args.onBehalfOf) {
            const addr = l.args.onBehalfOf.toLowerCase();
            if (!borrowers.has(addr)) {
              borrowers.add(addr);
              added++;
            }
          }
        }
      } catch (e) {}

      for (let i = 0; i < chunks; i++) {
        try {
          const toBlk = backfillCursor - i * 900;
          const fromBlk = toBlk - 900;
          const [logs, sLogs] = await Promise.all([
            aavePool.queryFilter(aavePool.filters.Borrow(), fromBlk, toBlk).catch(() => []),
            seamlessPool.queryFilter(seamlessPool.filters.Borrow(), fromBlk, toBlk).catch(() => [])
          ]);
          for (const l of [...logs, ...sLogs]) {
            if (l.args && l.args.onBehalfOf) {
              const addr = l.args.onBehalfOf.toLowerCase();
              if (!borrowers.has(addr)) {
                borrowers.add(addr);
                added++;
              }
            }
          }
        } catch (e) {}
      }
      backfillCursor -= chunks * 900;

      if (added > 0) {
        saveCache();
        console.log(`[+] Discovered ${added} active borrowers on Base (Total: ${borrowers.size})`);
      }
    } catch (e) {}
  }

  harvestBorrowers(3);

  let cycleCount = 0;
  let lastActiveDebt = 0;
  let lastMinHf = 999;
  let isScanning = false;

  async function executeAaveBaseLiquidation(borrower, resolved, hfFormatted, debtUSD, targetPool = AAVE_POOL_BASE, protocolLabel = "Aave") {
    const canLiquidateFull = hfFormatted < 0.95 || debtUSD < 2000;
    const rawSizes = canLiquidateFull
      ? [resolved.exactDebtAmount || resolved.debtToCover * 2n, resolved.debtToCover, resolved.debtToCover / 2n]
      : [resolved.debtToCover, resolved.debtToCover / 2n];
    const debtSizes = rawSizes.filter((d) => d && d > 0n);
    const swapPools = resolved.swapPools || v8Engine.getCandidateSwapPools(resolved.collateralAsset, resolved.debtAsset, UNISWAP_V3_ROUTER_BASE);

    const jobs = [];
    for (const debtAmt of debtSizes) {
      for (const sp of swapPools) {
        jobs.push(
          (async () => {
            const params = {
              protocolType: 0,
              poolOrMToken: targetPool,
              mTokenCollateral: ethers.ZeroAddress,
              borrower,
              collateralAsset: resolved.collateralAsset,
              debtAsset: resolved.debtAsset,
              debtToCover: debtAmt,
              swapRouter: sp.router,
              swapPoolFee: sp.fee,
              minNetProfit: 1n
            };
            const estGas = await sniperLiquidator.executeLiquidation.estimateGas(params);
            return { params, sp, estGas };
          })()
        );
      }
    }

    const winner = await Promise.any(jobs).catch(() => null);
    if (!winner || winner.estGas > 1800000n) return false;

    const { params, sp, estGas } = winner;
    console.log(
      `🚀 [BASE ${protocolLabel.toUpperCase()} SNIPER HIT] ${resolved.collateralSymbol}/${resolved.debtSymbol} via ${sp.venueName} (${sp.fee / 100}bps | Gas: ${estGas})! Offline Sign + Broadcast...`
    );

    const data = liquidatorContract.interface.encodeFunctionData("executeLiquidation", [params]);
    const rawPrio = cachedFeeData && cachedFeeData.maxPriorityFeePerGas ? (cachedFeeData.maxPriorityFeePerGas * 150n) / 100n : 40000000n;
    const maxPriorityFeePerGas = rawPrio > 250000000n ? 250000000n : (rawPrio < 40000000n ? 40000000n : rawPrio);
    const rawBase = cachedFeeData && cachedFeeData.maxFeePerGas ? (cachedFeeData.maxFeePerGas * 130n) / 100n : 25000000n;
    const maxFeePerGas = rawBase + maxPriorityFeePerGas;
    const nonceToUse = cachedNonce !== null ? cachedNonce++ : await sniperProvider.getTransactionCount(wallet.address, "pending");

    const rawTx = await wallet.signTransaction({
      to: LIQUIDATOR_CONTRACT,
      data,
      value: 0n,
      chainId: 8453,
      type: 2,
      nonce: nonceToUse,
      gasLimit: (estGas * 130n) / 100n,
      maxFeePerGas,
      maxPriorityFeePerGas
    });

    telemetry.recordStrikeAttempt({
      chainId: 8453,
      botName: `base-${protocolLabel.toLowerCase()}-liquidator`,
      routeName: `Liq-${protocolLabel}-${borrower.slice(0, 8)}`,
      loanAmount: params.debtToCover,
      decimals: 18,
      estGas,
      maxFeePerGas,
      maxPriorityFeePerGas,
      mode: "Flash-Liquidation"
    });
    const tx = await Promise.any([
      sniperProvider.broadcastTransaction(rawTx),
      provider.broadcastTransaction(rawTx)
    ]);
    console.log(`  ⚡ Liquidation Tx Hash: https://basescan.org/tx/${tx.hash}`);
    try {
      const rcpt = await waitForTxWithTimeout(tx, 45000);
      await refreshTxMeta();
      telemetry.recordStrikeResult({
        chainId: 8453,
        botName: "base-moonwell-liquidator",
        txHash: tx.hash,
        status: rcpt && rcpt.status === 1 ? 1 : 0,
        blockNumber: rcpt ? rcpt.blockNumber : null,
        gasUsed: rcpt ? rcpt.gasUsed : null,
        effectiveGasPrice: rcpt ? (rcpt.gasPrice || rcpt.effectiveGasPrice) : null
      });
      return true;
    } catch (e) {
      telemetry.recordStrikeResult({
        chainId: 8453,
        botName: "base-moonwell-liquidator",
        txHash: tx.hash,
        status: 0,
        errorReason: e.shortMessage || e.message
      });
      await refreshTxMeta();
      return false;
    }
  }

  async function executeMorphoBlueLiquidation(pos) {
    console.log(
      `\n🚨 [BASE MORPHO BLUE UNDERWATER] Market: ${pos.marketId.slice(0, 14)}... | Borrower: ${pos.borrower} | HF: ${pos.hf.toFixed(4)}`
    );
    const shareTiers = [pos.borrowShares, pos.borrowShares / 2n].filter((s) => s && s > 0n);
    const swapRoutes =
      pos.swapRoutes && pos.swapRoutes.length > 0
        ? pos.swapRoutes
        : v8Engine.getMorphoSwapRoutes(pos.meta.collateralToken, pos.meta.loanToken, UNISWAP_V3_ROUTER_BASE, MORPHO_BRIDGES_BASE);

    const jobs = [];
    for (const repaidShares of shareTiers) {
      for (const sr of swapRoutes) {
        jobs.push(
          (async () => {
            const mParams = {
              marketParams: {
                loanToken: pos.meta.loanToken,
                collateralToken: pos.meta.collateralToken,
                oracle: pos.meta.oracle,
                irm: pos.meta.irm,
                lltv: pos.meta.lltv
              },
              borrower: pos.borrower,
              seizedAssets: 0n,
              repaidShares,
              swapRouter1: sr.swapRouter1,
              swapFee1: sr.swapFee1,
              bridgeToken: sr.bridgeToken,
              swapRouter2: sr.swapRouter2,
              swapFee2: sr.swapFee2,
              minNetProfit: 1n
            };
            const estGas = await sniperLiquidator.executeMorphoLiquidation.estimateGas(mParams);
            return { mParams, sr, estGas };
          })()
        );
      }
    }

    const winner = await Promise.any(jobs).catch(() => null);
    if (!winner || winner.estGas > 1800000n) return false;

    const { mParams, sr, estGas } = winner;
    console.log(
      `🦋 [BASE MORPHO SNIPER HIT] Borrower ${pos.borrower} via ${sr.venueLabel} (Gas: ${estGas})! Offline Sign + Broadcast...`
    );

    const data = liquidatorContract.interface.encodeFunctionData("executeMorphoLiquidation", [mParams]);
    const rawPrio = cachedFeeData && cachedFeeData.maxPriorityFeePerGas ? (cachedFeeData.maxPriorityFeePerGas * 150n) / 100n : 40000000n;
    const maxPriorityFeePerGas = rawPrio > 250000000n ? 250000000n : (rawPrio < 40000000n ? 40000000n : rawPrio);
    const rawBase = cachedFeeData && cachedFeeData.maxFeePerGas ? (cachedFeeData.maxFeePerGas * 130n) / 100n : 25000000n;
    const maxFeePerGas = rawBase + maxPriorityFeePerGas;
    const nonceToUse = cachedNonce !== null ? cachedNonce++ : await sniperProvider.getTransactionCount(wallet.address, "pending");

    const rawTx = await wallet.signTransaction({
      to: LIQUIDATOR_CONTRACT,
      data,
      value: 0n,
      chainId: 8453,
      type: 2,
      nonce: nonceToUse,
      gasLimit: (estGas * 130n) / 100n,
      maxFeePerGas,
      maxPriorityFeePerGas
    });

    telemetry.recordStrikeAttempt({
      chainId: 8453,
      botName: "base-morpho-liquidator",
      routeName: `Morpho-${pos.borrower.slice(0, 8)}`,
      loanAmount: mParams.repaidShares,
      decimals: 18,
      estGas,
      maxFeePerGas,
      maxPriorityFeePerGas,
      mode: "Morpho-Collateral-Flash"
    });
    const tx = await Promise.any([
      sniperProvider.broadcastTransaction(rawTx),
      provider.broadcastTransaction(rawTx)
    ]);
    console.log(`  ⚡ Morpho Liquidation Tx Hash: https://basescan.org/tx/${tx.hash}`);
    try {
      const rcpt = await waitForTxWithTimeout(tx, 45000);
      await refreshTxMeta();
      telemetry.recordStrikeResult({
        chainId: 8453,
        botName: "base-morpho-liquidator",
        txHash: tx.hash,
        status: rcpt && rcpt.status === 1 ? 1 : 0,
        blockNumber: rcpt ? rcpt.blockNumber : null,
        gasUsed: rcpt ? rcpt.gasUsed : null,
        effectiveGasPrice: rcpt ? (rcpt.gasPrice || rcpt.effectiveGasPrice) : null
      });
      return true;
    } catch (e) {
      telemetry.recordStrikeResult({
        chainId: 8453,
        botName: "base-morpho-liquidator",
        txHash: tx.hash,
        status: 0,
        errorReason: e.shortMessage || e.message
      });
      await refreshTxMeta();
      return false;
    }
  }

  const activeSeamlessDebtBorrowers = new Set();
  const failedLiqCooldown = new Map();

  async function processBaseAaveData(borrower, data, isFullSweep) {
    if (data.totalDebtBase === 0n || data.totalCollateralBase === 0n) {
      hotBorrowers.delete(borrower);
      sniperBorrowers.delete(borrower);
      activeDebtBorrowers.delete(borrower);
      return null;
    }
    const hfFormatted = Number(ethers.formatUnits(data.healthFactor, 18));
    const debtUSD = Number(ethers.formatUnits(data.totalDebtBase, 8));
    const colUSD = Number(ethers.formatUnits(data.totalCollateralBase, 8));
    if (debtUSD < 5 || colUSD < 4 || hfFormatted <= 0.0001) {
      hotBorrowers.delete(borrower);
      sniperBorrowers.delete(borrower);
      activeDebtBorrowers.delete(borrower);
      return null;
    }

    activeDebtBorrowers.add(borrower);
    const onCooldown = Date.now() - (failedLiqCooldown.get(borrower) || 0) < 60000;

    if (hfFormatted < 1.12 && !onCooldown) {
      hotBorrowers.add(borrower);
      const cachedPlan = hotPlanCache.get(borrower);
      if (!cachedPlan || Date.now() - cachedPlan.ts > 45000) {
        v8Engine
          .resolveSmartLiquidationPlan(AAVE_DATA_PROVIDER_BASE, RESERVES, borrower, UNISWAP_V3_ROUTER_BASE)
          .then((plan) => hotPlanCache.set(borrower, plan))
          .catch(() => {});
      }
    } else if (hfFormatted >= 1.12) {
      hotBorrowers.delete(borrower);
      sniperBorrowers.delete(borrower);
    }

    if (hfFormatted < 1.045 && !onCooldown) {
      sniperBorrowers.add(borrower);
    } else {
      sniperBorrowers.delete(borrower);
    }

    if (hfFormatted < 1.0 && !onCooldown) {
      console.log(`\n🚨 [BASE AAVE UNDERWATER] ${borrower} | Debt: $${debtUSD.toFixed(2)} | Col: $${colUSD.toFixed(2)} | HF: ${hfFormatted.toFixed(4)}`);
      const resolved =
        hotPlanCache.get(borrower) ||
        (await v8Engine.resolveSmartLiquidationPlan(AAVE_DATA_PROVIDER_BASE, RESERVES, borrower, UNISWAP_V3_ROUTER_BASE));
      if (!resolved.unliquidatable && resolved.debtToCover > 0n && resolved.collateralAsset !== resolved.debtAsset) {
        const ok = await executeAaveBaseLiquidation(borrower, resolved, hfFormatted, debtUSD);
        if (!ok) {
          failedLiqCooldown.set(borrower, Date.now());
          sniperBorrowers.delete(borrower);
        }
      } else {
        failedLiqCooldown.set(borrower, Date.now());
        sniperBorrowers.delete(borrower);
      }
    }
    return { hf: hfFormatted, debtUSD };
  }

  async function batchCheckBaseAave(targetList, isFullSweep) {
    let minHf = 999;
    let activeWithDebt = 0;
    const CHUNK = 150;
    for (let i = 0; i < targetList.length; i += CHUNK) {
      const slice = targetList.slice(i, i + CHUNK);
      try {
        const calls = slice.map((b) => ({
          target: AAVE_POOL_BASE,
          allowFailure: true,
          callData: poolIface.encodeFunctionData("getUserAccountData", [b])
        }));
        const results = await v8Engine.chunkedAggregate3(calls, 150);
        for (let j = 0; j < slice.length; j++) {
          const r = results[j];
          if (r && r.success && r.returnData && r.returnData !== "0x") {
            const decoded = poolIface.decodeFunctionResult("getUserAccountData", r.returnData);
            const res = await processBaseAaveData(slice[j], decoded, isFullSweep);
            if (res) {
              activeWithDebt++;
              if (res.hf < minHf) minHf = res.hf;
            }
          }
        }
      } catch (e) {}
    }
    return { minHf, activeWithDebt };
  }

  async function processBaseSeamlessData(borrower, data, isFullSweep) {
    if (data.totalDebtBase === 0n || data.totalCollateralBase === 0n) {
      hotSeamlessBorrowers.delete(borrower);
      activeSeamlessDebtBorrowers.delete(borrower);
      return null;
    }
    const hfFormatted = Number(ethers.formatUnits(data.healthFactor, 18));
    const debtUSD = Number(ethers.formatUnits(data.totalDebtBase, 8));
    const colUSD = Number(ethers.formatUnits(data.totalCollateralBase, 8));
    if (debtUSD < 5 || colUSD < 4 || hfFormatted <= 0.0001) {
      hotSeamlessBorrowers.delete(borrower);
      activeSeamlessDebtBorrowers.delete(borrower);
      return null;
    }

    activeSeamlessDebtBorrowers.add(borrower);
    const onCooldown = Date.now() - (failedLiqCooldown.get(borrower) || 0) < 60000;

    if (hfFormatted < 1.12 && !onCooldown) {
      hotSeamlessBorrowers.add(borrower);
      const cachedPlan = hotSeamlessPlanCache.get(borrower);
      if (!cachedPlan || Date.now() - cachedPlan.ts > 45000) {
        v8Engine
          .resolveSmartLiquidationPlan(SEAMLESS_DATA_PROVIDER_BASE, RESERVES, borrower, UNISWAP_V3_ROUTER_BASE)
          .then((plan) => hotSeamlessPlanCache.set(borrower, plan))
          .catch(() => {});
      }
    } else if (hfFormatted >= 1.12) {
      hotSeamlessBorrowers.delete(borrower);
    }

    if (hfFormatted < 1.0 && !onCooldown) {
      console.log(`\n🚨 [BASE SEAMLESS UNDERWATER] ${borrower} | Debt: $${debtUSD.toFixed(2)} | Col: $${colUSD.toFixed(2)} | HF: ${hfFormatted.toFixed(4)}`);
      const resolved =
        hotSeamlessPlanCache.get(borrower) ||
        (await v8Engine.resolveSmartLiquidationPlan(SEAMLESS_DATA_PROVIDER_BASE, RESERVES, borrower, UNISWAP_V3_ROUTER_BASE));
      if (!resolved.unliquidatable && resolved.debtToCover > 0n && resolved.collateralAsset !== resolved.debtAsset) {
        const ok = await executeAaveBaseLiquidation(borrower, resolved, hfFormatted, debtUSD, SEAMLESS_POOL_BASE, "Seamless");
        if (!ok) failedLiqCooldown.set(borrower, Date.now());
      } else {
        failedLiqCooldown.set(borrower, Date.now());
      }
    }
    return { hf: hfFormatted, debtUSD };
  }

  async function batchCheckBaseSeamless(targetList, isFullSweep) {
    let minHf = 999;
    let activeWithDebt = 0;
    const CHUNK = 150;
    for (let i = 0; i < targetList.length; i += CHUNK) {
      const slice = targetList.slice(i, i + CHUNK);
      try {
        const calls = slice.map((b) => ({
          target: SEAMLESS_POOL_BASE,
          allowFailure: true,
          callData: poolIface.encodeFunctionData("getUserAccountData", [b])
        }));
        const results = await v8Engine.chunkedAggregate3(calls, 150);
        for (let j = 0; j < slice.length; j++) {
          const r = results[j];
          if (r && r.success && r.returnData && r.returnData !== "0x") {
            const decoded = poolIface.decodeFunctionResult("getUserAccountData", r.returnData);
            const res = await processBaseSeamlessData(slice[j], decoded, isFullSweep);
            if (res) {
              activeWithDebt++;
              if (res.hf < minHf) minHf = res.hf;
            }
          }
        }
      } catch (e) {}
    }
    return { minHf, activeWithDebt };
  }

  let isImpulseRunning = false;
  async function triggerOracleImpulse(source = "Polling") {
    if (isImpulseRunning) return;
    isImpulseRunning = true;
    try {
      if (sniperBorrowers.size > 0) {
        await batchCheckBaseAave(Array.from(sniperBorrowers), false);
      }
      if (hotBorrowers.size > 0 || hotSeamlessBorrowers.size > 0) {
        const hotList = Array.from(new Set([...hotBorrowers, ...hotSeamlessBorrowers]));
        await Promise.all([
          batchCheckBaseAave(hotList, false),
          batchCheckBaseSeamless(hotList, false)
        ]);
      }
      if (activeDebtBorrowers.size > 0) {
        const actList = Array.from(activeDebtBorrowers);
        await Promise.all([
          batchCheckBaseAave(actList, false),
          batchCheckBaseSeamless(actList, false)
        ]);
      }
    } catch (e) {
    } finally {
      isImpulseRunning = false;
    }
  }

  async function scanCycle(isOracleImpulse = false) {
    if (isScanning) return;
    isScanning = true;
    try {
      cycleCount++;
      const isFullSweep = !isOracleImpulse && (cycleCount % 24 === 1 || activeDebtBorrowers.size === 0);
      if (!isOracleImpulse && cycleCount % 16 === 0) harvestBorrowers(2);

      const aaveTargets = isFullSweep ? Array.from(borrowers) : Array.from(activeDebtBorrowers);
      const seamTargets = isFullSweep ? Array.from(borrowers) : Array.from(activeSeamlessDebtBorrowers);
      const [aaveRes, seamRes] = await Promise.all([
        batchCheckBaseAave(aaveTargets, isFullSweep),
        batchCheckBaseSeamless(seamTargets, isFullSweep)
      ]);
      const minHf = Math.min(aaveRes.minHf, seamRes.minHf);
      const activeWithDebt = aaveRes.activeWithDebt + seamRes.activeWithDebt;

      if (isFullSweep) {
        saveCache();
        const mwTargets = Array.from(borrowers).filter((b) => !badDebtMoonwell.has(b));
        const CHUNK = 150;
        for (let i = 0; i < mwTargets.length; i += CHUNK) {
          const slice = mwTargets.slice(i, i + CHUNK);
          try {
            const calls = slice.map((b) => ({
              target: MOONWELL_COMPTROLLER,
              allowFailure: true,
              callData: compIface.encodeFunctionData("getAccountLiquidity", [b])
            }));
            const results = await v8Engine.chunkedAggregate3(calls, 150);
            for (let j = 0; j < slice.length; j++) {
              const borrower = slice[j];
              const r = results[j];
              if (r && r.success && r.returnData && r.returnData !== "0x") {
                const [err, , shortfall] = compIface.decodeFunctionResult("getAccountLiquidity", r.returnData);
                if (err === 0n && shortfall > 0n) {
                  const sfUSD = Number(ethers.formatUnits(shortfall, 18));
                  if (sfUSD < 5.0) {
                    badDebtMoonwell.add(borrower);
                  } else {
                    const mw = await resolveMoonwellPair(provider, borrower);
                    if (mw.maxColBal < 100000n) {
                      badDebtMoonwell.add(borrower);
                    } else if (mw.debtToCover > 0n && mw.collateralAsset.toLowerCase() !== mw.debtAsset.toLowerCase()) {
                      console.log(`\n🚨 [BASE MOONWELL SHORTFALL] ${borrower} | Shortfall: $${sfUSD.toFixed(2)}`);
                      const swapPools = v8Engine.getCandidateSwapPools(mw.collateralAsset, mw.debtAsset, UNISWAP_V3_ROUTER_BASE);
                      for (const sp of swapPools) {
                        try {
                          const params = {
                            protocolType: 1,
                            poolOrMToken: mw.poolOrMToken,
                            mTokenCollateral: mw.mTokenCollateral,
                            borrower,
                            collateralAsset: mw.collateralAsset,
                            debtAsset: mw.debtAsset,
                            debtToCover: mw.debtToCover,
                            swapRouter: sp.router,
                            swapPoolFee: sp.fee,
                            minNetProfit: 1n
                          };
                          await sniperLiquidator.executeLiquidation.staticCall(params);
                          const txOpts = { gasLimit: 1300000 };
                          if (cachedNonce !== null) txOpts.nonce = cachedNonce++;
                          const tx = await sniperLiquidator.executeLiquidation(params, txOpts);
                          console.log(`  Moonwell Liquidation Tx: https://basescan.org/tx/${tx.hash}`);
                          await waitForTxWithTimeout(tx, 45000);
                          await refreshTxMeta();
                          break;
                        } catch (e) {}
                      }
                    }
                  }
                }
              }
            }
          } catch (e) {}
        }
      }

      if (isFullSweep) {
        lastActiveDebt = activeWithDebt;
        lastMinHf = minHf;
        if (!global.morphoBaseMap) global.morphoBaseMap = new Map();
        const mb = await v8Engine.scanMorphoBluePositions(
          MORPHO_BLUE_BASE,
          provider,
          global.morphoBaseMap,
          UNISWAP_V3_ROUTER_BASE,
          MORPHO_BRIDGES_BASE
        );
        if (mb.minHf < lastMinHf) lastMinHf = mb.minHf;
        if (mb.underwater && mb.underwater.length > 0) {
          for (const pos of mb.underwater) {
            await executeMorphoBlueLiquidation(pos);
          }
        }
      } else if (minHf < lastMinHf) {
        lastMinHf = minHf;
      }

      if (!isOracleImpulse && cycleCount % 5 === 1) {
        const mbCount = global.morphoBaseMap ? global.morphoBaseMap.size : 0;
        console.log(
          `[${new Date().toLocaleTimeString()}] Base v8.5 Liq Scan #${cycleCount} | Active Debt: ${activeDebtBorrowers.size}/${borrowers.size} (🦋Morpho: ${mbCount} | 🔥Hot Aave:${hotBorrowers.size} Seam:${hotSeamlessBorrowers.size} | 🎯Sniper: ${sniperBorrowers.size} | ⚡OracleEv: ${oracleTriggers}) | Lowest HF: ${lastMinHf < 100 ? lastMinHf.toFixed(4) : "Safe"}`
        );
      }
    } finally {
      isScanning = false;
    }
  }

  let isSniping = false;
  setInterval(async () => {
    if (isSniping) return;
    isSniping = true;
    try {
      if (oracleFeeds.length > 0) {
        const curBlk = await provider.getBlockNumber().catch(() => 0);
        if (curBlk > lastOracleBlock) {
          const fromBlk = lastOracleBlock + 1;
          const toBlk = Math.min(curBlk, fromBlk + 15);
          lastOracleBlock = toBlk;
          const logs = await provider
            .getLogs({
              address: oracleFeeds,
              topics: [ANSWER_UPDATED_TOPIC],
              fromBlock: fromBlk,
              toBlock: toBlk
            })
            .catch(() => []);
          if (logs.length > 0) {
            oracleTriggers += logs.length;
            await triggerOracleImpulse("HTTP-Log");
          }
        }
      }

      if (sniperBorrowers.size > 0) {
        await batchCheckBaseAave(Array.from(sniperBorrowers), false);
      }
    } catch (e) {
    } finally {
      isSniping = false;
    }
  }, 1000);

  await scanCycle();
  setInterval(() => scanCycle(false), 4500);
}

main().catch((err) => {
  console.error("Fatal Base v8 Liquidator Error:", err.message);
  process.exit(1);
});
