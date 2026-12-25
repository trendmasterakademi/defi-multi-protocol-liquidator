const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const ALCHEMY_KEY = process.env.ALCHEMY_API_KEY || "alch_3jpuY0GSX3_0xtlxij6mB";

const CHAINS = {
  arbitrum: {
    chainId: 42161,
    name: "Arbitrum",
    rpcUrl: `https://arb-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}`,
    publicRpc: "https://arb1.arbitrum.io/rpc",
    dataProvider: "0x69FA688f1Dc47d4B5d8029D5a35FB7a548310654",
    cacheFile: path.resolve(__dirname, "../borrowers_arb.json"),
    maxPagesPerToken: 25,
    defaultBatchSize: "0x3e8"
  },
  base: {
    chainId: 8453,
    name: "Base",
    rpcUrl: `https://base-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}`,
    publicRpc: "https://mainnet.base.org",
    dataProvider: "0x2d8A3C5677189723C4cB8873CfC9C8976FDF38Ac",
    cacheFile: path.resolve(__dirname, "../borrowers_base.json"),
    maxPagesPerToken: 25,
    defaultBatchSize: "0xfa" // 250 for Base prevents Alchemy 500 query timeout
  },
  polygon: {
    chainId: 137,
    name: "Polygon",
    rpcUrl: `https://polygon-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}`,
    publicRpc: "https://polygon-rpc.com",
    dataProvider: "0x243Aa95cAC2a25651eda86e80bEe66114413c43b",
    cacheFile: path.resolve(__dirname, "../borrowers_poly.json"),
    maxPagesPerToken: 20,
    defaultBatchSize: "0x64" // 100 for Polygon prevents Alchemy 500 query timeout
  },
  optimism: {
    chainId: 10,
    name: "Optimism",
    rpcUrl: `https://opt-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}`,
    publicRpc: "https://mainnet.optimism.io",
    dataProvider: "0x243Aa95cAC2a25651eda86e80bEe66114413c43b",
    cacheFile: path.resolve(__dirname, "../borrowers_opt.json"),
    maxPagesPerToken: 20,
    defaultBatchSize: "0x64" // 100 for Optimism prevents Alchemy 500 query timeout
  }
};

const DATA_PROVIDER_ABI = [
  "function getAllReservesTokens() external view returns (tuple(string symbol, address tokenAddress)[])",
  "function getReserveTokensAddresses(address asset) external view returns (address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress)"
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchAssetTransfersWithRetry(provider, params, retries = 2) {
  let curParams = { ...params };
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await provider.send("alchemy_getAssetTransfers", [curParams]);
      return res;
    } catch (err) {
      if (attempt === retries) throw err;
      if (curParams.maxCount === "0x3e8") curParams.maxCount = "0x1f4";
      else if (curParams.maxCount === "0x1f4") curParams.maxCount = "0xfa";
      const delay = 800;
      console.warn(`\n    [!] Retry ${attempt}/${retries} with maxCount=${curParams.maxCount} after ${delay}ms...`);
      await sleep(delay);
    }
  }
}

async function harvestChain(chainKey) {
  const cfg = CHAINS[chainKey];
  console.log(`\n========================================================`);
  console.log(`🚀 Harvesting Historical Borrowers for ${cfg.name.toUpperCase()} (Chain ID: ${cfg.chainId})`);
  console.log(`========================================================`);

  // Load existing cache
  let existing = [];
  try {
    if (fs.existsSync(cfg.cacheFile)) {
      existing = JSON.parse(fs.readFileSync(cfg.cacheFile, "utf8"));
    }
  } catch (e) {
    console.warn(`Could not read existing cache: ${e.message}`);
  }

  const borrowerSet = new Set(
    existing.map((a) => (typeof a === "string" ? a.toLowerCase() : "")).filter((a) => ethers.isAddress(a))
  );
  const initialCount = borrowerSet.size;
  console.log(`Existing Cached Borrowers: ${initialCount}`);

  const alchemyProvider = new ethers.JsonRpcProvider(cfg.rpcUrl, undefined, { staticNetwork: true });

  let defaultFromBlock = "0x0";
  try {
    const curBlk = await alchemyProvider.getBlockNumber();
    if (cfg.chainId === 137 || cfg.chainId === 10) {
      defaultFromBlock = "0x" + Math.max(0, curBlk - 15000000).toString(16);
      console.log(`Optimized fromBlock: ${defaultFromBlock} (curBlock: ${curBlk})`);
    }
  } catch (e) {}

  // 1. Discover all Aave V3 Debt Tokens
  const debtTokens = [];
  try {
    const dpContract = new ethers.Contract(cfg.dataProvider, DATA_PROVIDER_ABI, alchemyProvider);
    const reserves = await dpContract.getAllReservesTokens();
    console.log(`Discovered ${reserves.length} active reserves on ${cfg.name} Aave V3`);

    for (const r of reserves) {
      try {
        const tokenAddrs = await dpContract.getReserveTokensAddresses(r.tokenAddress);
        if (tokenAddrs.variableDebtTokenAddress && tokenAddrs.variableDebtTokenAddress !== ethers.ZeroAddress) {
          debtTokens.push({
            protocol: "Aave V3",
            symbol: r.symbol,
            debtAddress: tokenAddrs.variableDebtTokenAddress.toLowerCase()
          });
        }
      } catch (e) {}
    }
  } catch (err) {
    console.error(`Failed to query Aave DataProvider: ${err.message}`);
  }

  // 2. If Base, also discover Seamless Protocol Debt Tokens
  if (cfg.seamlessDataProvider) {
    try {
      const sdpContract = new ethers.Contract(cfg.seamlessDataProvider, DATA_PROVIDER_ABI, alchemyProvider);
      const sReserves = await sdpContract.getAllReservesTokens();
      console.log(`Discovered ${sReserves.length} active reserves on Seamless Protocol`);
      for (const r of sReserves) {
        try {
          const tokenAddrs = await sdpContract.getReserveTokensAddresses(r.tokenAddress);
          if (tokenAddrs.variableDebtTokenAddress && tokenAddrs.variableDebtTokenAddress !== ethers.ZeroAddress) {
            debtTokens.push({
              protocol: "Seamless",
              symbol: `s${r.symbol}`,
              debtAddress: tokenAddrs.variableDebtTokenAddress.toLowerCase()
            });
          }
        } catch (e) {}
      }
    } catch (err) {
      console.warn(`Failed Seamless DataProvider query: ${err.message}`);
    }
  }

  console.log(`Total debt tokens to scrape on ${cfg.name}: ${debtTokens.length}`);

  // Prioritize high-demand tokens: USDC, WETH, WBTC, USDT, DAI, cbBTC, OP, ARB, POL
  const highPriority = ["USDC", "WETH", "WBTC", "USDT", "DAI", "cbBTC", "OP", "ARB", "POL", "MATIC"];
  debtTokens.sort((a, b) => {
    const aHigh = highPriority.some((p) => a.symbol.includes(p)) ? 1 : 0;
    const bHigh = highPriority.some((p) => b.symbol.includes(p)) ? 1 : 0;
    return bHigh - aHigh;
  });

  // 3. Harvest transfers from Alchemy in DESCENDING order (newest loans first)
  let totalNewOnChain = 0;

  for (let idx = 0; idx < debtTokens.length; idx++) {
    const token = debtTokens[idx];
    const isHigh = highPriority.some((p) => token.symbol.includes(p));
    const maxPages = isHigh ? cfg.maxPagesPerToken : Math.min(5, cfg.maxPagesPerToken);

    process.stdout.write(
      `[${idx + 1}/${debtTokens.length}] Scraping ${token.protocol} ${token.symbol} (${token.debtAddress.slice(0, 10)}...)... `
    );

    let pageKey = null;
    let pageCount = 0;
    let tokenBorrowers = 0;
    let tokenNew = 0;

    try {
      while (pageCount < maxPages) {
        const params = {
          fromBlock: defaultFromBlock,
          toBlock: "latest",
          order: "desc",
          contractAddresses: [token.debtAddress],
          category: ["erc20"],
          fromAddress: "0x0000000000000000000000000000000000000000",
          maxCount: cfg.defaultBatchSize || "0x1f4"
        };
        if (pageKey) params.pageKey = pageKey;

        const res = await fetchAssetTransfersWithRetry(alchemyProvider, params);
        pageCount++;

        if (res.transfers && res.transfers.length > 0) {
          for (const t of res.transfers) {
            if (t.to && ethers.isAddress(t.to)) {
              const u = t.to.toLowerCase();
              tokenBorrowers++;
              if (!borrowerSet.has(u)) {
                borrowerSet.add(u);
                tokenNew++;
                totalNewOnChain++;
              }
            }
          }
        }

        if (!res.pageKey) break;
        pageKey = res.pageKey;
        await sleep(150);
      }

      console.log(`Fetched ${tokenBorrowers} mints across ${pageCount} pages (+${tokenNew} new addresses)`);
    } catch (err) {
      console.log(`Skipped due to error: ${err.message?.slice(0, 60)}`);
    }

    // Save progressively every 3 tokens
    if (idx % 3 === 0 && totalNewOnChain > 0) {
      const progressArr = Array.from(borrowerSet).sort();
      fs.writeFileSync(cfg.cacheFile, JSON.stringify(progressArr, null, 2));
    }
  }

  // Final write
  const finalArr = Array.from(borrowerSet).sort();
  fs.writeFileSync(cfg.cacheFile, JSON.stringify(finalArr, null, 2));

  console.log(`\n✅ ${cfg.name} Harvesting Complete!`);
  console.log(`   Initial: ${initialCount} -> Final: ${finalArr.length} (+${totalNewOnChain} new unique borrowers)`);
  console.log(`   Saved to: ${cfg.cacheFile}`);

  if (chainKey === "arbitrum") {
    const t1 = "0xce83f2a1d2b2afebeaa70ce8eb495abd31b25b34";
    const t2 = "0xff5ae4793bc792a71aff4818e6ccc71dbd19e16f";
    const hasT1 = borrowerSet.has(t1);
    const hasT2 = borrowerSet.has(t2);
    console.log(`   🎯 Target 1 (0xCE83...) captured? ${hasT1 ? "YES ✅" : "NO ❌"}`);
    console.log(`   🎯 Target 2 (0xfF5A...) captured? ${hasT2 ? "YES ✅" : "NO ❌"}`);
  }

  alchemyProvider.destroy();
  return { chain: cfg.name, initial: initialCount, final: finalArr.length, added: totalNewOnChain };
}

async function main() {
  const targetChain = process.argv[2] ? process.argv[2].toLowerCase() : "all";
  const results = [];

  if (targetChain === "all") {
    for (const k of Object.keys(CHAINS)) {
      try {
        const r = await harvestChain(k);
        results.push(r);
      } catch (e) {
        console.error(`Chain ${k} failed:`, e.message);
      }
    }
  } else if (CHAINS[targetChain]) {
    const r = await harvestChain(targetChain);
    results.push(r);
  } else {
    console.error(`Unknown chain: ${targetChain}. Available: ${Object.keys(CHAINS).join(", ")} or "all"`);
    process.exit(1);
  }

  console.log("\n========================================================");
  console.log("📊 HARVESTING SUMMARY ACROSS FLEET");
  console.log("========================================================");
  console.table(results);
  process.exit(0);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
