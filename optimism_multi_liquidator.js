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

const OPTIMISM_NETWORK = new ethers.Network("optimism", 10);

const LIQUIDATOR_CONTRACT = "0x3A324215A791dAc1beB986A2EA45439DfD405220";
const AAVE_POOL_OPTIMISM = "0x794a61358D6845594F94dc1DB02A252b5b4814aD";
const AAVE_DATA_PROVIDER_OPTIMISM = "0x243Aa95cAC2a25651eda86e80bEe66114413c43b";
const UNISWAP_ROUTER_OPTIMISM = "0xE592427A0AEce92De3Edee1F18E0157C05861564";

const VENUES = [
  { name: "UniV4",   address: "0xD195846320dDa37a58375e1BcD85C5c394D6f3cf", fees: [25, 100, 500, 501, 3000] },
  { name: "UniV3",   address: "0xE592427A0AEce92De3Edee1F18E0157C05861564", fees: [100, 500, 3000] },
  { name: "SushiV3", address: "0x8516944E89f296eb6473d70aED0Ba12088016c9e", fees: [100, 500, 3000] }
];

const RESERVES = [
  { symbol: "WETH",   address: "0x4200000000000000000000000000000000000006", decimals: 18, approxUsd: 2450 },
  { symbol: "wstETH", address: "0x1F32b1c2345538c0c6f582fCB022739c4A194Ebb", decimals: 18, approxUsd: 2900 },
  { symbol: "rETH",   address: "0x9Bcef72be871e61ED4fBbc7630889beE758eb81D", decimals: 18, approxUsd: 2750 },
  { symbol: "OP",     address: "0x4200000000000000000000000000000000000042", decimals: 18, approxUsd: 1.50 },
  { symbol: "WBTC",   address: "0x68f180fcCe6836688e9084f035309E29Bf0A2095", decimals: 8,  approxUsd: 65000 },
  { symbol: "USDC",   address: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", decimals: 6,  approxUsd: 1 },
  { symbol: "USDC.e", address: "0x7F5c764cBc14f9669B88837ca1490cCa17c31607", decimals: 6,  approxUsd: 1 },
  { symbol: "USDT",   address: "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58", decimals: 6,  approxUsd: 1 },
  { symbol: "DAI",    address: "0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1", decimals: 18, approxUsd: 1 },
  { symbol: "LINK",   address: "0x350a791Bfc2C21F9Ed5d10980Dad2e2638ffa7f6", decimals: 18, approxUsd: 11.5 },
  { symbol: "AAVE",   address: "0x76FB31fb4af56892A25e32cFC43De717950c9278", decimals: 18, approxUsd: 150 }
];

const POOL_ABI = [
  "function getUserAccountData(address user) view returns (uint256 totalCollateralBase, uint256 totalDebtBase, uint256 availableBorrowsBase, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)",
  "event Borrow(address indexed reserve, address user, address indexed onBehalfOf, uint256 amount, uint8 interestRateMode, uint256 borrowRate, uint16 indexed referralCode)"
];

const LIQUIDATOR_ABI = [
  "function executeLiquidation(tuple(uint8 protocolType, address poolOrMToken, address mTokenCollateral, address borrower, address collateralAsset, address debtAsset, uint256 debtToCover, address swapRouter, uint24 swapPoolFee, uint256 minNetProfit) params) external",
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
  console.log("☠️ DYNAMIC MULTI-PROTOCOL LIQUIDATOR v8 (OPTIMISM | MULTICALL3 + ORACLE TRIGGER)");
  console.log("==================================================");

  const rpcUrl = process.env.OPTIMISM_RPC_URL || "https://optimism-rpc.publicnode.com";
  const provider = makeTimedProvider(rpcUrl, OPTIMISM_NETWORK, 6000);
  const backupProvider = makeTimedProvider("https://mainnet.optimism.io", OPTIMISM_NETWORK, 6000);
  const wallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider);

  const liquidatorContract = new ethers.Contract(LIQUIDATOR_CONTRACT, LIQUIDATOR_ABI, wallet);
  const aavePool = new ethers.Contract(AAVE_POOL_OPTIMISM, POOL_ABI, provider);
  const poolIface = new ethers.Interface(POOL_ABI);

  const drpcKey = process.env.DRPC_API_KEY || "AlqbZnoB5E5fi8RQL5Hcl0WDNyhWyyMR8Ynmbj3Fs6u0";
  const sniperProvider = makeTimedProvider(`https://lb.drpc.org/ogrpc?network=optimism&dkey=${drpcKey}`, OPTIMISM_NETWORK, 6000);
  const sniperLiquidator = new ethers.Contract(
    LIQUIDATOR_CONTRACT,
    LIQUIDATOR_ABI,
    new ethers.Wallet(process.env.PRIVATE_KEY, sniperProvider)
  );

  let wsProvider = null;
  try {
    const wsUrl = process.env.OPT_WS_URL || `wss://lb.drpc.org/ogws?network=optimism&dkey=${drpcKey}`;
    wsProvider = new ethers.WebSocketProvider(wsUrl);
  } catch (e) {
    console.warn(`[!] Optimism WebSocket Init Warning: ${e.message}`);
  }

  const v8Engine = new LiquidationV8Engine([provider, backupProvider, sniperProvider], 10);
  const indexedPools = await v8Engine.indexReservePools(RESERVES, VENUES);
  const oracleFeeds = await v8Engine.discoverOracleAggregators(AAVE_POOL_OPTIMISM, RESERVES);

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
  const cacheFile = path.resolve(__dirname, "borrowers_opt.json");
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

  console.log("Bot Wallet:           ", wallet.address);
  console.log("Liquidator Contract:  ", LIQUIDATOR_CONTRACT);
  console.log(`v8 Cross-DEX Pools:    ${indexedPools} Liquid V3 Pools Pre-Indexed (UniV3, SushiV3)`);
  console.log(`Chainlink Feeds:       ${oracleFeeds.length} On-Chain Oracle Aggregators Watched (0ms AnswerUpdated)`);
  console.log("Cached Borrowers:     ", borrowers.size);

  if (wsProvider && oracleFeeds.length > 0) {
    try {
      wsProvider.on({ address: oracleFeeds, topics: [ANSWER_UPDATED_TOPIC] }, (log) => {
        oracleTriggers++;
        triggerOracleImpulse("WebSocket");
      });
      console.log(`[+] Optimism WebSocket Connected: 0ms Chainlink event stream active`);
    } catch (e) {
      console.warn(`[!] Optimism WebSocket subscription error: ${e.message}`);
    }
  }

  function saveCache() {
    try {
      fs.writeFileSync(cacheFile, JSON.stringify(Array.from(borrowers), null, 2));
    } catch (e) {}
  }

  // Upgraded 2,000-block chunk harvester on Optimism for rapid borrower universe expansion
  async function harvestBorrowers(chunks = 3) {
    try {
      const blk = await provider.getBlockNumber();
      if (backfillCursor === 0) backfillCursor = blk;
      let added = 0;
      const STEP = 1800;

      try {
        const latestLogs = await aavePool.queryFilter(aavePool.filters.Borrow(), blk - STEP, blk);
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
          const toBlk = backfillCursor - i * STEP;
          const fromBlk = toBlk - STEP;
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
      backfillCursor -= chunks * STEP;

      if (added > 0) {
        saveCache();
        console.log(`[+] Discovered ${added} active borrowers on Optimism (Total: ${borrowers.size})`);
      }
    } catch (e) {}
  }

  harvestBorrowers(5);

  let scanCount = 0;
  let lastActiveDebt = 0;
  let lastMinHf = 999;
  let isScanning = false;

  async function executeOptimismTurboLiquidation(borrower, resolved, hf, debtUSD) {
    const canLiquidateFull = hf < 0.95 || debtUSD < 2000;
    const rawSizes = canLiquidateFull
      ? [resolved.exactDebtAmount || resolved.debtToCover * 2n, resolved.debtToCover, resolved.debtToCover / 2n]
      : [resolved.debtToCover, resolved.debtToCover / 2n];
    const debtSizes = rawSizes.filter((d) => d && d > 0n);
    const swapPools = resolved.swapPools || v8Engine.getCandidateSwapPools(resolved.collateralAsset, resolved.debtAsset, UNISWAP_ROUTER_OPTIMISM);

    const jobs = [];
    for (const debtAmt of debtSizes) {
      for (const sp of swapPools) {
        jobs.push(
          (async () => {
            const params = {
              protocolType: 0,
              poolOrMToken: AAVE_POOL_OPTIMISM,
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
      `🚀 [OPTIMISM v8 SNIPER HIT] ${resolved.collateralSymbol}/${resolved.debtSymbol} via ${sp.venueName} (${sp.fee / 100}bps | Gas: ${estGas})! Offline Sign + Broadcast...`
    );

    const data = liquidatorContract.interface.encodeFunctionData("executeLiquidation", [params]);
    const rawPrio = cachedFeeData && cachedFeeData.maxPriorityFeePerGas ? (cachedFeeData.maxPriorityFeePerGas * 150n) / 100n : 35000000n;
    const maxPriorityFeePerGas = rawPrio > 200000000n ? 200000000n : (rawPrio < 35000000n ? 35000000n : rawPrio);
    const rawBase = cachedFeeData && cachedFeeData.maxFeePerGas ? (cachedFeeData.maxFeePerGas * 130n) / 100n : 20000000n;
    const maxFeePerGas = rawBase + maxPriorityFeePerGas;
    const nonceToUse = cachedNonce !== null ? cachedNonce++ : await sniperProvider.getTransactionCount(wallet.address, "pending");

    const rawTx = await wallet.signTransaction({
      to: LIQUIDATOR_CONTRACT,
      data,
      value: 0n,
      chainId: 10,
      type: 2,
      nonce: nonceToUse,
      gasLimit: (estGas * 130n) / 100n,
      maxFeePerGas,
      maxPriorityFeePerGas
    });

    const tx = await Promise.any([
      sniperProvider.broadcastTransaction(rawTx),
      provider.broadcastTransaction(rawTx)
    ]);
    console.log(`   ⚡ Tx Broadcasted: https://optimistic.etherscan.io/tx/${tx.hash}`);
    await waitForTxWithTimeout(tx, 45000);
    await refreshTxMeta();
    return true;
  }

  const failedLiqCooldown = new Map();

  async function processOptimismData(borrower, accountData, isFullSweep) {
    if (accountData.totalDebtBase === 0n || accountData.totalCollateralBase === 0n) {
      hotBorrowers.delete(borrower);
      sniperBorrowers.delete(borrower);
      activeDebtBorrowers.delete(borrower);
      return null;
    }

    const hf = Number(ethers.formatUnits(accountData.healthFactor, 18));
    const debtUSD = Number(ethers.formatUnits(accountData.totalDebtBase, 8));
    const colUSD = Number(ethers.formatUnits(accountData.totalCollateralBase, 8));
    if (debtUSD < 5 || colUSD < 4 || hf <= 0.0001) {
      hotBorrowers.delete(borrower);
      sniperBorrowers.delete(borrower);
      activeDebtBorrowers.delete(borrower);
      return null;
    }

    activeDebtBorrowers.add(borrower);
    const onCooldown = Date.now() - (failedLiqCooldown.get(borrower) || 0) < 60000;

    if (hf < 1.12 && !onCooldown) {
      hotBorrowers.add(borrower);
      const cachedPlan = hotPlanCache.get(borrower);
      if (!cachedPlan || Date.now() - cachedPlan.ts > 45000) {
        v8Engine
          .resolveSmartLiquidationPlan(AAVE_DATA_PROVIDER_OPTIMISM, RESERVES, borrower, UNISWAP_ROUTER_OPTIMISM)
          .then((plan) => hotPlanCache.set(borrower, plan))
          .catch(() => {});
      }
    } else if (hf >= 1.12) {
      hotBorrowers.delete(borrower);
      sniperBorrowers.delete(borrower);
    }

    if (hf < 1.045 && !onCooldown) {
      sniperBorrowers.add(borrower);
    } else {
      sniperBorrowers.delete(borrower);
    }

    if (hf < 1.0 && !onCooldown) {
      console.log(`\n🚨 [OPTIMISM UNDERWATER] ${borrower} | Debt: $${debtUSD.toFixed(2)} | Col: $${colUSD.toFixed(2)} | HF: ${hf.toFixed(4)}`);
      const resolved =
        hotPlanCache.get(borrower) ||
        (await v8Engine.resolveSmartLiquidationPlan(AAVE_DATA_PROVIDER_OPTIMISM, RESERVES, borrower, UNISWAP_ROUTER_OPTIMISM));

      if (!resolved.unliquidatable && resolved.debtToCover > 0n && resolved.collateralAsset !== resolved.debtAsset) {
        const ok = await executeOptimismTurboLiquidation(borrower, resolved, hf, debtUSD);
        if (!ok) {
          failedLiqCooldown.set(borrower, Date.now());
          sniperBorrowers.delete(borrower);
        }
      } else {
        failedLiqCooldown.set(borrower, Date.now());
        sniperBorrowers.delete(borrower);
      }
    }
    return { hf, debtUSD };
  }

  async function batchCheckOptimism(targetList, isFullSweep) {
    let minHf = 999;
    let activeWithDebt = 0;
    const CHUNK = 65;
    for (let i = 0; i < targetList.length; i += CHUNK) {
      const slice = targetList.slice(i, i + CHUNK);
      try {
        const calls = slice.map((b) => ({
          target: AAVE_POOL_OPTIMISM,
          allowFailure: true,
          callData: poolIface.encodeFunctionData("getUserAccountData", [b])
        }));
        const results = await v8Engine.chunkedAggregate3(calls, 65);
        for (let j = 0; j < slice.length; j++) {
          const r = results[j];
          if (r && r.success && r.returnData && r.returnData !== "0x") {
            const decoded = poolIface.decodeFunctionResult("getUserAccountData", r.returnData);
            const res = await processOptimismData(slice[j], decoded, isFullSweep);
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
        await batchCheckOptimism(Array.from(sniperBorrowers), false);
      }
      if (hotBorrowers.size > 0) {
        await batchCheckOptimism(Array.from(hotBorrowers), false);
      }
      if (activeDebtBorrowers.size > 0) {
        await batchCheckOptimism(Array.from(activeDebtBorrowers), false);
      }
    } catch (e) {
    } finally {
      isImpulseRunning = false;
    }
  }

  async function scanLoop(isOracleImpulse = false) {
    if (isScanning) return;
    isScanning = true;
    try {
      scanCount++;
      const isFullSweep = !isOracleImpulse && (scanCount % 24 === 1 || activeDebtBorrowers.size === 0);
      if (!isOracleImpulse && scanCount % 16 === 0) harvestBorrowers(2);

      const targetList = isFullSweep ? Array.from(borrowers) : Array.from(activeDebtBorrowers);
      const { minHf, activeWithDebt } = await batchCheckOptimism(targetList, isFullSweep);

      if (isFullSweep) {
        saveCache();
        lastActiveDebt = activeWithDebt;
        lastMinHf = minHf;
      } else if (minHf < lastMinHf) {
        lastMinHf = minHf;
      }

      if (!isOracleImpulse && scanCount % 5 === 1) {
        console.log(
          `[${new Date().toLocaleTimeString()}] Optimism v8 Liq Scan #${scanCount} | Active Debt: ${activeDebtBorrowers.size}/${borrowers.size} (🔥Hot: ${hotBorrowers.size} | 🎯Sniper: ${sniperBorrowers.size} | ⚡OracleEv: ${oracleTriggers}) | Lowest HF: ${lastMinHf < 100 ? lastMinHf.toFixed(4) : "Safe"}`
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
        await batchCheckOptimism(Array.from(sniperBorrowers), false);
      }
    } catch (e) {
    } finally {
      isSniping = false;
    }
  }, 1000);

  await scanLoop();
  setInterval(() => scanLoop(false), 4500);
}

main().catch((err) => {
  console.error("Fatal Optimism v8 Liquidator Error:", err.message);
  process.exit(1);
});
