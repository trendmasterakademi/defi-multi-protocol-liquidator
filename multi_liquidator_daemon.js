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

const ARB_NETWORK = new ethers.Network("arbitrum", 42161);

const LIQUIDATOR_CONTRACT = "0x54dd14Ab96F4BA2A8d5Bb6036F26f17C127b3f4A";
const AAVE_POOL_ARB = "0x794a61358D6845594F94dc1DB02A252b5b4814aD";
const AAVE_DATA_PROVIDER_ARB = "0x69FA688f1Dc47d4B5d8029D5a35FB7a548310654";
const UNISWAP_V3_ROUTER = "0xE592427A0AEce92De3Edee1F18E0157C05861564";

const MORPHO_BLUE_ARB = "0x6c247b1F6182318877311737BaC0844bAa518F5e";
const MORPHO_BRIDGES_ARB = [
  "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1", // WETH
  "0xaf88d065e77c8cC2239327C5EDb3A432268e5831"  // USDC
];
const VENUES = [
  { name: "UniV4",   address: "0xD2BD2fbe5A35DFe1143f5c941882F001EffD65E4", fees: [25, 100, 500, 501, 3000] },
  { name: "UniV3",   address: "0xE592427A0AEce92De3Edee1F18E0157C05861564", fees: [100, 500, 3000] },
  { name: "CakeV3",  address: "0x1b81D678ffb9C0263b24A97847620C99d213eB14", fees: [100, 500, 2500] },
  { name: "SushiV3", address: "0x8A21F6768C1f8075791D08546Dadf6daA0bE820c", fees: [100, 500, 3000] }
];

const RESERVES = [
  { symbol: "WETH",   address: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1", decimals: 18, approxUsd: 2450 },
  { symbol: "wstETH", address: "0x5979D7b546E38E414F7E9822514be443A4800529", decimals: 18, approxUsd: 2900 },
  { symbol: "weETH",  address: "0x35751007a407ca6FEFfE80b3cB397736D2cf4dbe", decimals: 18, approxUsd: 2580 },
  { symbol: "rETH",   address: "0xEC70Dcb4A1EFa46b8F2D97C310C9c4790ba5ffA8", decimals: 18, approxUsd: 2750 },
  { symbol: "WBTC",   address: "0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f", decimals: 8,  approxUsd: 65000 },
  { symbol: "USDC",   address: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", decimals: 6,  approxUsd: 1 },
  { symbol: "USDC.e", address: "0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8", decimals: 6,  approxUsd: 1 },
  { symbol: "USDT",   address: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", decimals: 6,  approxUsd: 1 },
  { symbol: "DAI",    address: "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1", decimals: 18, approxUsd: 1 },
  { symbol: "ARB",    address: "0x912CE59144191C1204E64559FE8253a0e49E6548", decimals: 18, approxUsd: 0.80 },
  { symbol: "LINK",   address: "0xf97f4df75117a78c1A5a0DBb814Af92458539FB4", decimals: 18, approxUsd: 11.5 },
  { symbol: "AAVE",   address: "0xba5DdD1f9d7F570dc94a51479a000E3BCE967196", decimals: 18, approxUsd: 150 }
];

const POOL_ABI = [
  "function getUserAccountData(address user) view returns (uint256 totalCollateralBase, uint256 totalDebtBase, uint256 availableBorrowsBase, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)",
  "event Borrow(address indexed reserve, address user, address indexed onBehalfOf, uint256 amount, uint8 interestRateMode, uint256 borrowRate, uint16 indexed referralCode)"
];

const LIQUIDATOR_ABI = [
  "function executeLiquidation(tuple(uint8 protocolType, address poolOrMToken, address mTokenCollateral, address borrower, address collateralAsset, address debtAsset, uint256 debtToCover, address swapRouter, uint24 swapPoolFee, uint256 minNetProfit) params) external",
  "function executeMorphoLiquidation(tuple(tuple(address loanToken, address collateralToken, address oracle, address irm, uint256 lltv) marketParams, address borrower, uint256 seizedAssets, uint256 repaidShares, address swapRouter1, uint24 swapFee1, address bridgeToken, address swapRouter2, uint24 swapFee2, uint256 minNetProfit) mParams) external returns (uint256 seizedAssetsOut, uint256 repaidAssetsOut)",
  "function owner() view returns (address)"
];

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
  console.log("☠️ DYNAMIC MULTI-PROTOCOL LIQUIDATOR v8 (ARBITRUM | MULTICALL3 + ORACLE TRIGGER)");
  console.log("==================================================");

  const rpcUrl = process.env.ARBITRUM_RPC_URL || "https://arb1.arbitrum.io/rpc";
  const provider = makeTimedProvider(rpcUrl, ARB_NETWORK, 6000);
  const backupProvider = makeTimedProvider("https://arbitrum-one.publicnode.com", ARB_NETWORK, 6000);
  const wallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider);

  const aavePool = new ethers.Contract(AAVE_POOL_ARB, POOL_ABI, provider);
  const poolIface = new ethers.Interface(POOL_ABI);
  const liquidatorContract = new ethers.Contract(LIQUIDATOR_CONTRACT, LIQUIDATOR_ABI, wallet);

  const drpcKey = process.env.DRPC_API_KEY || "AlqbZnoB5E5fi8RQL5Hcl0WDNyhWyyMR8Ynmbj3Fs6u0";
  const sniperProvider = makeTimedProvider(`https://lb.drpc.org/ogrpc?network=arbitrum&dkey=${drpcKey}`, ARB_NETWORK, 6000);
  const sniperLiquidator = new ethers.Contract(
    LIQUIDATOR_CONTRACT,
    LIQUIDATOR_ABI,
    new ethers.Wallet(process.env.PRIVATE_KEY, sniperProvider)
  );

  let wsProvider = null;
  try {
    const wsUrl = process.env.ARB_WS_URL || `wss://lb.drpc.org/ogws?network=arbitrum&dkey=${drpcKey}`;
    wsProvider = new ethers.WebSocketProvider(wsUrl);
  } catch (e) {
    console.warn(`[!] Arbitrum WebSocket Init Warning: ${e.message}`);
  }

  const v8Engine = new LiquidationV8Engine([provider, backupProvider, sniperProvider], 42161);
  const indexedPools = await v8Engine.indexReservePools(RESERVES, VENUES);
  const oracleFeeds = await v8Engine.discoverOracleAggregators(AAVE_POOL_ARB, RESERVES);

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
  const cacheFile = path.resolve(__dirname, "borrowers_arb.json");
  let cached = [];
  try {
    if (fs.existsSync(cacheFile)) cached = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
  } catch (e) {}

  const borrowers = new Set(cached.map((a) => a.toLowerCase()).filter((a) => ethers.isAddress(a)));
  const activeDebtBorrowers = new Set();
  const hotBorrowers = new Set();
  const sniperBorrowers = new Set();
  const hotPlanCache = new Map();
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
      console.log(`[+] Arbitrum WebSocket Connected: 0ms Chainlink event stream active`);
    } catch (e) {
      console.warn(`[!] Arbitrum WebSocket subscription error: ${e.message}`);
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
        const latestLogs = await aavePool.queryFilter(aavePool.filters.Borrow(), blk - 900, blk);
        for (const l of latestLogs) {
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
          const logs = await aavePool.queryFilter(aavePool.filters.Borrow(), fromBlk, toBlk);
          for (const l of logs) {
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
        console.log(`[+] Discovered ${added} active borrowers on Arbitrum (Total: ${borrowers.size})`);
      }
    } catch (e) {}
  }

  harvestBorrowers(3);

  let cycleCount = 0;
  let lastActiveDebt = 0;
  let lastMinHf = 999;

  async function executeTurboLiquidation(poolAddress, borrowerAddr, resolved, hfFormatted, debtUSD) {
    const canLiquidateFull = hfFormatted < 0.95 || debtUSD < 2000;
    const rawSizes = canLiquidateFull
      ? [resolved.exactDebtAmount || resolved.debtToCover * 2n, resolved.debtToCover, resolved.debtToCover / 2n]
      : [resolved.debtToCover, resolved.debtToCover / 2n];
    const debtSizes = rawSizes.filter((d) => d && d > 0n);
    const swapPools = resolved.swapPools || v8Engine.getCandidateSwapPools(resolved.collateralAsset, resolved.debtAsset, UNISWAP_V3_ROUTER);

    const jobs = [];
    for (const debtAmt of debtSizes) {
      for (const sp of swapPools) {
        jobs.push(
          (async () => {
            const params = {
              protocolType: 0,
              poolOrMToken: poolAddress,
              mTokenCollateral: ethers.ZeroAddress,
              borrower: borrowerAddr,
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
      `🚀 [v8 TURBO LIQ HIT] ${resolved.collateralSymbol}/${resolved.debtSymbol} via ${sp.venueName} (${sp.fee / 100}bps | Gas: ${estGas})! Offline Sign + Broadcast...`
    );

    const data = liquidatorContract.interface.encodeFunctionData("executeLiquidation", [params]);
    const rawPrio = cachedFeeData && cachedFeeData.maxPriorityFeePerGas ? (cachedFeeData.maxPriorityFeePerGas * 150n) / 100n : 75000000n;
    const maxPriorityFeePerGas = rawPrio > 350000000n ? 350000000n : (rawPrio < 75000000n ? 75000000n : rawPrio);
    const rawBase = cachedFeeData && cachedFeeData.maxFeePerGas ? (cachedFeeData.maxFeePerGas * 135n) / 100n : 90000000n;
    const maxFeePerGas = rawBase + maxPriorityFeePerGas;
    const nonceToUse = cachedNonce !== null ? cachedNonce++ : await sniperProvider.getTransactionCount(wallet.address, "pending");

    const rawTx = await wallet.signTransaction({
      to: LIQUIDATOR_CONTRACT,
      data,
      value: 0n,
      chainId: 42161,
      type: 2,
      nonce: nonceToUse,
      gasLimit: (estGas * 130n) / 100n,
      maxFeePerGas,
      maxPriorityFeePerGas
    });

    telemetry.recordStrikeAttempt({
      chainId: 42161,
      botName: "arbitrum-aave-liquidator",
      routeName: `Liq-AaveV3-${borrowerAddr.slice(0, 8)}`,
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
    console.log(`  ⚡ Liquidation Tx Hash: https://arbiscan.io/tx/${tx.hash}`);
    try {
      const rcpt = await waitForTxWithTimeout(tx, 45000);
      await refreshTxMeta();
      telemetry.recordStrikeResult({
        chainId: 42161,
        botName: "arbitrum-aave-liquidator",
        txHash: tx.hash,
        status: rcpt && rcpt.status === 1 ? 1 : 0,
        blockNumber: rcpt ? rcpt.blockNumber : null,
        gasUsed: rcpt ? rcpt.gasUsed : null,
        effectiveGasPrice: rcpt ? (rcpt.gasPrice || rcpt.effectiveGasPrice) : null
      });
      console.log(`  ✅ Liquidation Confirmed on Arbitrum!`);
      return true;
    } catch (e) {
      telemetry.recordStrikeResult({
        chainId: 42161,
        botName: "arbitrum-aave-liquidator",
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
      `\n🚨 [ARBITRUM MORPHO BLUE UNDERWATER] Market: ${pos.marketId.slice(0, 14)}... | Borrower: ${pos.borrower} | HF: ${pos.hf.toFixed(4)}`
    );
    const shareTiers = [pos.borrowShares, pos.borrowShares / 2n].filter((s) => s && s > 0n);
    const swapRoutes =
      pos.swapRoutes && pos.swapRoutes.length > 0
        ? pos.swapRoutes
        : v8Engine.getMorphoSwapRoutes(pos.meta.collateralToken, pos.meta.loanToken, UNISWAP_V3_ROUTER, MORPHO_BRIDGES_ARB);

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
      `🦋 [ARB MORPHO SNIPER HIT] Borrower ${pos.borrower} via ${sr.venueLabel} (Gas: ${estGas})! Offline Sign + Broadcast...`
    );

    const data = liquidatorContract.interface.encodeFunctionData("executeMorphoLiquidation", [mParams]);
    const rawPrio = cachedFeeData && cachedFeeData.maxPriorityFeePerGas ? (cachedFeeData.maxPriorityFeePerGas * 150n) / 100n : 75000000n;
    const maxPriorityFeePerGas = rawPrio > 350000000n ? 350000000n : (rawPrio < 75000000n ? 75000000n : rawPrio);
    const rawBase = cachedFeeData && cachedFeeData.maxFeePerGas ? (cachedFeeData.maxFeePerGas * 135n) / 100n : 90000000n;
    const maxFeePerGas = rawBase + maxPriorityFeePerGas;
    const nonceToUse = cachedNonce !== null ? cachedNonce++ : await sniperProvider.getTransactionCount(wallet.address, "pending");

    const rawTx = await wallet.signTransaction({
      to: LIQUIDATOR_CONTRACT,
      data,
      value: 0n,
      chainId: 42161,
      type: 2,
      nonce: nonceToUse,
      gasLimit: (estGas * 130n) / 100n,
      maxFeePerGas,
      maxPriorityFeePerGas
    });

    telemetry.recordStrikeAttempt({
      chainId: 42161,
      botName: "arbitrum-morpho-liquidator",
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
    console.log(`  ⚡ Morpho Liquidation Tx Hash: https://arbiscan.io/tx/${tx.hash}`);
    try {
      const rcpt = await waitForTxWithTimeout(tx, 45000);
      await refreshTxMeta();
      telemetry.recordStrikeResult({
        chainId: 42161,
        botName: "arbitrum-morpho-liquidator",
        txHash: tx.hash,
        status: rcpt && rcpt.status === 1 ? 1 : 0,
        blockNumber: rcpt ? rcpt.blockNumber : null,
        gasUsed: rcpt ? rcpt.gasUsed : null,
        effectiveGasPrice: rcpt ? (rcpt.gasPrice || rcpt.effectiveGasPrice) : null
      });
      return true;
    } catch (e) {
      telemetry.recordStrikeResult({
        chainId: 42161,
        botName: "arbitrum-morpho-liquidator",
        txHash: tx.hash,
        status: 0,
        errorReason: e.shortMessage || e.message
      });
      await refreshTxMeta();
      return false;
    }
  }

  const failedLiqCooldown = new Map();

  async function processBorrowerData(poolAddress, protocolName, borrowerAddr, data, isFullSweep) {
    if (data.totalDebtBase === 0n || data.totalCollateralBase === 0n) {
      hotBorrowers.delete(borrowerAddr);
      sniperBorrowers.delete(borrowerAddr);
      activeDebtBorrowers.delete(borrowerAddr);
      return null;
    }

    const hfFormatted = Number(ethers.formatUnits(data.healthFactor, 18));
    const debtUSD = Number(ethers.formatUnits(data.totalDebtBase, 8));
    const colUSD = Number(ethers.formatUnits(data.totalCollateralBase, 8));
    if (debtUSD < 8 || colUSD < 5 || hfFormatted <= 0.0001) {
      hotBorrowers.delete(borrowerAddr);
      sniperBorrowers.delete(borrowerAddr);
      activeDebtBorrowers.delete(borrowerAddr);
      return null;
    }

    activeDebtBorrowers.add(borrowerAddr);
    const onCooldown = Date.now() - (failedLiqCooldown.get(borrowerAddr) || 0) < 60000;

    if (hfFormatted < 1.12 && !onCooldown) {
      hotBorrowers.add(borrowerAddr);
      const cachedPlan = hotPlanCache.get(borrowerAddr);
      if (!cachedPlan || Date.now() - cachedPlan.ts > 45000) {
        v8Engine
          .resolveSmartLiquidationPlan(AAVE_DATA_PROVIDER_ARB, RESERVES, borrowerAddr, UNISWAP_V3_ROUTER)
          .then((plan) => hotPlanCache.set(borrowerAddr, plan))
          .catch(() => {});
      }
    } else if (hfFormatted >= 1.12) {
      hotBorrowers.delete(borrowerAddr);
      sniperBorrowers.delete(borrowerAddr);
    }

    if (hfFormatted < 1.045 && !onCooldown) {
      sniperBorrowers.add(borrowerAddr);
    } else {
      sniperBorrowers.delete(borrowerAddr);
    }

    if (hfFormatted < 1.0 && !onCooldown) {
      console.log(
        `\n🚨 [UNDERWATER BORROWER] ${protocolName} | ${borrowerAddr} | Debt: $${debtUSD.toFixed(2)} | Col: $${colUSD.toFixed(2)} | HF: ${hfFormatted.toFixed(4)}`
      );
      const resolved =
        hotPlanCache.get(borrowerAddr) ||
        (await v8Engine.resolveSmartLiquidationPlan(AAVE_DATA_PROVIDER_ARB, RESERVES, borrowerAddr, UNISWAP_V3_ROUTER));

      if (!resolved.unliquidatable && resolved.debtToCover > 0n && resolved.collateralAsset !== resolved.debtAsset) {
        const ok = await executeTurboLiquidation(poolAddress, borrowerAddr, resolved, hfFormatted, debtUSD);
        if (!ok) {
          failedLiqCooldown.set(borrowerAddr, Date.now());
          sniperBorrowers.delete(borrowerAddr);
        }
      } else {
        failedLiqCooldown.set(borrowerAddr, Date.now());
        sniperBorrowers.delete(borrowerAddr);
      }
    }
    return { hf: hfFormatted, debtUSD };
  }

  async function batchCheckBorrowers(poolAddress, protocolName, list, isFullSweep) {
    let minHf = 999;
    let activeWithDebt = 0;
    const CHUNK = 65;
    for (let i = 0; i < list.length; i += CHUNK) {
      const slice = list.slice(i, i + CHUNK);
      try {
        const calls = slice.map((b) => ({
          target: poolAddress,
          allowFailure: true,
          callData: poolIface.encodeFunctionData("getUserAccountData", [b])
        }));
        const results = await v8Engine.chunkedAggregate3(calls, 65);
        for (let j = 0; j < slice.length; j++) {
          const r = results[j];
          if (r && r.success && r.returnData && r.returnData !== "0x") {
            const decoded = poolIface.decodeFunctionResult("getUserAccountData", r.returnData);
            const res = await processBorrowerData(poolAddress, protocolName, slice[j], decoded, isFullSweep);
            if (res) {
              activeWithDebt++;
              if (res.hf < minHf) minHf = res.hf;
            }
          }
        }
      } catch (e) {}
    }
    if (isFullSweep) saveCache();
    return { minHf, activeWithDebt };
  }

  let isImpulseRunning = false;
  async function triggerOracleImpulse(source = "Polling") {
    if (isImpulseRunning) return;
    isImpulseRunning = true;
    try {
      // 1. Sniper Borrowers (HF < 1.045)
      if (sniperBorrowers.size > 0) {
        await batchCheckBorrowers(AAVE_POOL_ARB, `Aave v3 [${source}-SNIPER]`, Array.from(sniperBorrowers), false);
      }
      // 2. Hot Borrowers (HF < 1.150)
      if (hotBorrowers.size > 0) {
        await batchCheckBorrowers(AAVE_POOL_ARB, `Aave v3 [${source}-HOT]`, Array.from(hotBorrowers), false);
      }
      // 3. Active Debt Borrowers (all accounts currently holding open debt)
      if (activeDebtBorrowers.size > 0) {
        await batchCheckBorrowers(AAVE_POOL_ARB, `Aave v3 [${source}-ACTIVE]`, Array.from(activeDebtBorrowers), false);
      }
    } catch (e) {
    } finally {
      isImpulseRunning = false;
    }
  }

  let isScanning = false;

  async function scanCycle(isOracleImpulse = false) {
    if (isScanning) return;
    isScanning = true;
    try {
      cycleCount++;
      const isFullSweep = !isOracleImpulse && (cycleCount % 24 === 1 || activeDebtBorrowers.size === 0);
      if (!isOracleImpulse && cycleCount % 16 === 0) harvestBorrowers(2);

      const targetList = isFullSweep ? Array.from(borrowers) : Array.from(activeDebtBorrowers);
      const aaveBatch = await batchCheckBorrowers(AAVE_POOL_ARB, "Aave v3", targetList, isFullSweep);
      const minHf = aaveBatch.minHf;
      const activeWithDebt = aaveBatch.activeWithDebt;

      if (isFullSweep) {
        lastActiveDebt = activeWithDebt;
        lastMinHf = minHf;
        if (!global.morphoArbMap) global.morphoArbMap = new Map();
        const mb = await v8Engine.scanMorphoBluePositions(
          MORPHO_BLUE_ARB,
          provider,
          global.morphoArbMap,
          UNISWAP_V3_ROUTER,
          MORPHO_BRIDGES_ARB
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
        const mbCount = global.morphoArbMap ? global.morphoArbMap.size : 0;
        console.log(
          `[${new Date().toLocaleTimeString()}] Arbitrum v8 Liq Scan #${cycleCount} | Active Debt: ${activeDebtBorrowers.size}/${borrowers.size} (🦋Morpho: ${mbCount} | 🔥Hot: ${hotBorrowers.size} | 🎯Sniper: ${sniperBorrowers.size} | ⚡OracleEv: ${oracleTriggers}) | Lowest HF: ${lastMinHf < 100 ? lastMinHf.toFixed(4) : "Safe"}`
        );
      }
    } catch (err) {
    } finally {
      isScanning = false;
    }
  }

  // 1000ms 1-RPC Multicall3 Sniper + Non-Skipping Chainlink AnswerUpdated Oracle Watcher
  let isSniping = false;
  setInterval(async () => {
    if (isSniping) return;
    isSniping = true;
    try {
      // 1. Non-skipping Chainlink AnswerUpdated block monitor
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

      // 2. 1-RPC Multicall3 sweep of all Sniper Borrowers (HF < 1.045)
      if (sniperBorrowers.size > 0) {
        await batchCheckBorrowers(AAVE_POOL_ARB, "Aave v3 [SNIPER]", Array.from(sniperBorrowers), false);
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
  console.error("Fatal Arbitrum v8 Liquidator Error:", err.message);
  process.exit(1);
});
