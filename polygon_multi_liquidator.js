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

const POLYGON_NETWORK = new ethers.Network("polygon", 137);

const LIQUIDATOR_CONTRACT = "0xD92fd012836041cB7909345b7e02EBA5028056cF";
const AAVE_POOL_POLYGON = "0x794a61358D6845594F94dc1DB02A252b5b4814aD";
const AAVE_DATA_PROVIDER_POLYGON = "0x243Aa95cAC2a25651eda86e80bEe66114413c43b";
const UNISWAP_ROUTER_POLYGON = "0xE592427A0AEce92De3Edee1F18E0157C05861564";

const VENUES = [
  { name: "UniV4",   address: "0x2e3168A7d1b083D5Cd91EC0AA00c3bcB2d0090Bb", fees: [25, 100, 500, 501, 3000] },
  { name: "UniV3",   address: "0xE592427A0AEce92De3Edee1F18E0157C05861564", fees: [100, 500, 3000] },
  { name: "SushiV3", address: "0x0aF89E1620b96170e2a9D0b68fEebb767eD044c3", fees: [100, 500, 3000] }
];

const RESERVES = [
  { symbol: "WPOL",    address: "0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270", decimals: 18, approxUsd: 0.38 },
  { symbol: "stMATIC", address: "0x3A58a54C066FdC0f2D55FC9C89F0415C92eBf3C4", decimals: 18, approxUsd: 0.42 },
  { symbol: "MaticX",  address: "0xfa68FB4628DFF1028CFEc22b4162FCcd0d45efb6", decimals: 18, approxUsd: 0.42 },
  { symbol: "WETH",    address: "0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619", decimals: 18, approxUsd: 2450 },
  { symbol: "wstETH",  address: "0x03b54A6e9a984069379fae1a4fC4dBAE93B3bCCD", decimals: 18, approxUsd: 2900 },
  { symbol: "WBTC",    address: "0x1BFD67037B42Cf73acF2047067bd4F2C47D9BfD6", decimals: 8,  approxUsd: 65000 },
  { symbol: "USDC",    address: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", decimals: 6,  approxUsd: 1 },
  { symbol: "USDC.e",  address: "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174", decimals: 6,  approxUsd: 1 },
  { symbol: "USDT",    address: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", decimals: 6,  approxUsd: 1 },
  { symbol: "DAI",     address: "0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063", decimals: 18, approxUsd: 1 },
  { symbol: "LINK",    address: "0x53e0bca35ec356bd5dddfebbd1fc0fd03fabad39", decimals: 18, approxUsd: 11.5 },
  { symbol: "AAVE",    address: "0xD6DF932A45C0f255f85145f286eA0b292B21C90B", decimals: 18, approxUsd: 150 }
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
  console.log("☠️ DYNAMIC MULTI-PROTOCOL LIQUIDATOR v8 (POLYGON | MULTICALL3 + ORACLE TRIGGER)");
  console.log("==================================================");

  const rpcUrl = process.env.POLYGON_RPC_URL || "https://polygon-bor-rpc.publicnode.com";
  const provider = makeTimedProvider(rpcUrl, POLYGON_NETWORK, 6000);
  const backupProvider = makeTimedProvider("https://polygon.drpc.org", POLYGON_NETWORK, 6000);
  const wallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider);

  const liquidatorContract = new ethers.Contract(LIQUIDATOR_CONTRACT, LIQUIDATOR_ABI, wallet);
  const aavePool = new ethers.Contract(AAVE_POOL_POLYGON, POOL_ABI, provider);
  const poolIface = new ethers.Interface(POOL_ABI);

  const drpcKey = process.env.DRPC_API_KEY || "AlqbZnoB5E5fi8RQL5Hcl0WDNyhWyyMR8Ynmbj3Fs6u0";
  const sniperProvider = makeTimedProvider(`https://lb.drpc.org/ogrpc?network=polygon&dkey=${drpcKey}`, POLYGON_NETWORK, 6000);
  const sniperLiquidator = new ethers.Contract(
    LIQUIDATOR_CONTRACT,
    LIQUIDATOR_ABI,
    new ethers.Wallet(process.env.PRIVATE_KEY, sniperProvider)
  );

  let wsProvider = null;
  try {
    const wsUrl = process.env.POLYGON_WS_URL || `wss://lb.drpc.org/ogws?network=polygon&dkey=${drpcKey}`;
    wsProvider = new ethers.WebSocketProvider(wsUrl);
  } catch (e) {
    console.warn(`[!] Polygon WebSocket Init Warning: ${e.message}`);
  }

  const v8Engine = new LiquidationV8Engine([provider, backupProvider, sniperProvider], 137);
  const indexedPools = await v8Engine.indexReservePools(RESERVES, VENUES);
  const oracleFeeds = await v8Engine.discoverOracleAggregators(AAVE_POOL_POLYGON, RESERVES);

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
  const cacheFile = path.resolve(__dirname, "borrowers_poly.json");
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
      console.log(`[+] Polygon WebSocket Connected: 0ms Chainlink event stream active`);
    } catch (e) {
      console.warn(`[!] Polygon WebSocket subscription error: ${e.message}`);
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
        const latestLogs = await aavePool.queryFilter(aavePool.filters.Borrow(), blk - 700, blk);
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
          const toBlk = backfillCursor - i * 700;
          const fromBlk = toBlk - 700;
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
      backfillCursor -= chunks * 700;

      if (added > 0) {
        saveCache();
        console.log(`[+] Discovered ${added} active borrowers on Polygon (Total: ${borrowers.size})`);
      }
    } catch (e) {}
  }

  harvestBorrowers(3);

  let scanCount = 0;
  let lastActiveDebt = 0;
  let lastMinHf = 999;
  let isScanning = false;

  async function executePolygonTurboLiquidation(borrower, resolved, hf, debtUSD) {
    const canLiquidateFull = hf < 0.95 || debtUSD < 2000;
    const rawSizes = canLiquidateFull
      ? [resolved.exactDebtAmount || resolved.debtToCover * 2n, resolved.debtToCover, resolved.debtToCover / 2n]
      : [resolved.debtToCover, resolved.debtToCover / 2n];
    const debtSizes = rawSizes.filter((d) => d && d > 0n);
    const swapPools = resolved.swapPools || v8Engine.getCandidateSwapPools(resolved.collateralAsset, resolved.debtAsset, UNISWAP_ROUTER_POLYGON);

    const jobs = [];
    for (const debtAmt of debtSizes) {
      for (const sp of swapPools) {
        jobs.push(
          (async () => {
            const params = {
              protocolType: 0,
              poolOrMToken: AAVE_POOL_POLYGON,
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
      `🚀 [POLYGON v8 SNIPER HIT] ${resolved.collateralSymbol}/${resolved.debtSymbol} via ${sp.venueName} (${sp.fee / 100}bps | Gas: ${estGas})! Offline Sign + Broadcast...`
    );

    const data = liquidatorContract.interface.encodeFunctionData("executeLiquidation", [params]);
    const basePrio = cachedFeeData && cachedFeeData.maxPriorityFeePerGas ? (cachedFeeData.maxPriorityFeePerGas * 160n) / 100n : 60000000000n;
    const maxPriorityFeePerGas = basePrio > 250000000000n ? 250000000000n : (basePrio < 60000000000n ? 60000000000n : basePrio);
    const rawBase = cachedFeeData && cachedFeeData.maxFeePerGas ? (cachedFeeData.maxFeePerGas * 140n) / 100n : 80000000000n;
    const maxFeePerGas = rawBase + maxPriorityFeePerGas;
    const nonceToUse = cachedNonce !== null ? cachedNonce++ : await sniperProvider.getTransactionCount(wallet.address, "pending");

    const rawTx = await wallet.signTransaction({
      to: LIQUIDATOR_CONTRACT,
      data,
      value: 0n,
      chainId: 137,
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
    console.log(`   ⚡ Tx Broadcasted: https://polygonscan.com/tx/${tx.hash}`);
    await waitForTxWithTimeout(tx, 45000);
    await refreshTxMeta();
    return true;
  }

  const failedLiqCooldown = new Map();

  async function processPolygonData(borrower, accountData, isFullSweep) {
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
          .resolveSmartLiquidationPlan(AAVE_DATA_PROVIDER_POLYGON, RESERVES, borrower, UNISWAP_ROUTER_POLYGON)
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
      console.log(`\n🚨 [POLYGON UNDERWATER] ${borrower} | Debt: $${debtUSD.toFixed(2)} | Col: $${colUSD.toFixed(2)} | HF: ${hf.toFixed(4)}`);
      const resolved =
        hotPlanCache.get(borrower) ||
        (await v8Engine.resolveSmartLiquidationPlan(AAVE_DATA_PROVIDER_POLYGON, RESERVES, borrower, UNISWAP_ROUTER_POLYGON));

      if (!resolved.unliquidatable && resolved.debtToCover > 0n && resolved.collateralAsset !== resolved.debtAsset) {
        const ok = await executePolygonTurboLiquidation(borrower, resolved, hf, debtUSD);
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

  async function batchCheckPolygon(targetList, isFullSweep) {
    let minHf = 999;
    let activeWithDebt = 0;
    const CHUNK = 65;
    for (let i = 0; i < targetList.length; i += CHUNK) {
      const slice = targetList.slice(i, i + CHUNK);
      try {
        const calls = slice.map((b) => ({
          target: AAVE_POOL_POLYGON,
          allowFailure: true,
          callData: poolIface.encodeFunctionData("getUserAccountData", [b])
        }));
        const results = await v8Engine.chunkedAggregate3(calls, 65);
        for (let j = 0; j < slice.length; j++) {
          const r = results[j];
          if (r && r.success && r.returnData && r.returnData !== "0x") {
            const decoded = poolIface.decodeFunctionResult("getUserAccountData", r.returnData);
            const res = await processPolygonData(slice[j], decoded, isFullSweep);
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
        await batchCheckPolygon(Array.from(sniperBorrowers), false);
      }
      if (hotBorrowers.size > 0) {
        await batchCheckPolygon(Array.from(hotBorrowers), false);
      }
      if (activeDebtBorrowers.size > 0) {
        await batchCheckPolygon(Array.from(activeDebtBorrowers), false);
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
      const { minHf, activeWithDebt } = await batchCheckPolygon(targetList, isFullSweep);

      if (isFullSweep) {
        saveCache();
        lastActiveDebt = activeWithDebt;
        lastMinHf = minHf;
      } else if (minHf < lastMinHf) {
        lastMinHf = minHf;
      }

      if (!isOracleImpulse && scanCount % 5 === 1) {
        console.log(
          `[${new Date().toLocaleTimeString()}] Polygon v8 Liq Scan #${scanCount} | Active Debt: ${activeDebtBorrowers.size}/${borrowers.size} (🔥Hot: ${hotBorrowers.size} | 🎯Sniper: ${sniperBorrowers.size} | ⚡OracleEv: ${oracleTriggers}) | Lowest HF: ${lastMinHf < 100 ? lastMinHf.toFixed(4) : "Safe"}`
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
        await batchCheckPolygon(Array.from(sniperBorrowers), false);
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
  console.error("Fatal Polygon v8 Liquidator Error:", err.message);
  process.exit(1);
});
