const { ethers } = require("ethers");

const MULTICALL3_ADDRESS = "0xcA11bde05977b3631167028862bE2a173976CA11";
const MULTICALL3_ABI = [
  "function aggregate3(tuple(address target, bool allowFailure, bytes callData)[] calls) view returns (tuple(bool success, bytes returnData)[])"
];

const ROUTER_FACTORY_ABI = ["function factory() view returns (address)"];
const V3_FACTORY_ABI = ["function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)"];
const V3_POOL_ABI = [
  "function liquidity() view returns (uint128)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)"
];
const DATA_PROVIDER_ABI = [
  "function getUserReserveData(address asset, address user) view returns (uint256 currentATokenBalance, uint256 currentStableDebt, uint256 currentVariableDebt, uint256 principalStableDebt, uint256 scaledVariableDebt, uint256 stableBorrowRate, uint256 liquidityRate, uint40 stableRateLastUpdated, bool usageAsCollateralEnabled)"
];
const AAVE_POOL_PROVIDER_ABI = [
  "function ADDRESSES_PROVIDER() view returns (address)"
];
const ADDRESSES_PROVIDER_ABI = [
  "function getPriceOracle() view returns (address)"
];
const AAVE_ORACLE_ABI = [
  "function getSourceOfAsset(address asset) view returns (address)"
];
const CHAINLINK_PROXY_ABI = [
  "function aggregator() view returns (address)",
  "function ASSET_TO_USD_AGGREGATOR() view returns (address)",
  "function BASE_TO_USD_AGGREGATOR() view returns (address)"
];

// Chainlink AnswerUpdated(int256 indexed current, uint256 indexed roundId, uint256 updatedAt)
const ANSWER_UPDATED_TOPIC = "0x0559884fd3a460db3073b7fc896cc77986f16e378210ded43186175bf646fc5f";

const routerIface = new ethers.Interface(ROUTER_FACTORY_ABI);
const v3FactoryIface = new ethers.Interface(V3_FACTORY_ABI);
const v3PoolIface = new ethers.Interface(V3_POOL_ABI);
const dataIface = new ethers.Interface(DATA_PROVIDER_ABI);
const aavePoolProvIface = new ethers.Interface(AAVE_POOL_PROVIDER_ABI);
const addrProvIface = new ethers.Interface(ADDRESSES_PROVIDER_ABI);
const oracleIface = new ethers.Interface(AAVE_ORACLE_ABI);
const clProxyIface = new ethers.Interface(CHAINLINK_PROXY_ABI);

const SLOT0_CALLDATA = "0x3850c7bd";
const LIQUIDITY_CALLDATA = v3PoolIface.encodeFunctionData("liquidity", []);

class LiquidationV8Engine {
  constructor(providers, chainId) {
    this.providers = Array.isArray(providers) ? providers : [providers];
    this.chainId = chainId;
    this.multicalls = this.providers.map(
      (p) => new ethers.Contract(MULTICALL3_ADDRESS, MULTICALL3_ABI, p)
    );
    this.mcIdx = 0;
    this.pairPoolsMap = new Map(); // `${t0Low}-${t1Low}` -> Array<{ router, fee, venueName, poolAddr, liquidity }>
    this.oracleEmitAddresses = [];
  }

  getNextMulticall() {
    const mc = this.multicalls[this.mcIdx % this.multicalls.length];
    this.mcIdx++;
    return mc;
  }

  async chunkedAggregate3(calls, chunkSize = 100) {
    const allResults = [];
    for (let offset = 0; offset < calls.length; offset += chunkSize) {
      const slice = calls.slice(offset, offset + chunkSize);
      let chunkRes = null;
      for (let attempt = 0; attempt < this.multicalls.length; attempt++) {
        const mc = this.getNextMulticall();
        try {
          chunkRes = await Promise.race([
            mc.aggregate3.staticCall(slice),
            new Promise((_, rej) => setTimeout(() => rej(new Error("Multicall timeout")), 4500))
          ]);
          break;
        } catch (e) {}
      }
      if (!chunkRes) {
        chunkRes = slice.map(() => ({ success: false, returnData: "0x" }));
      }
      for (const r of chunkRes) allResults.push(r);
    }
    return allResults;
  }

  pairKey(addrA, addrB) {
    const a = addrA.toLowerCase();
    const b = addrB.toLowerCase();
    return a < b ? `${a}-${b}` : `${b}-${a}`;
  }

  /**
   * Pre-indexes all liquid V3 pools (UniV3, PancakeV3, SushiV3) across all reserve token pairs via Multicall3.
   */
  async indexReservePools(reserves, venues) {
    const fCalls = venues.map((v) => ({
      target: v.address.toLowerCase(),
      allowFailure: true,
      callData: routerIface.encodeFunctionData("factory", [])
    }));
    const fRes = await this.chunkedAggregate3(fCalls, 30);
    const activeVenues = [];
    for (let i = 0; i < venues.length; i++) {
      if (fRes[i] && fRes[i].success && fRes[i].returnData && fRes[i].returnData.length >= 66) {
        const [fac] = routerIface.decodeFunctionResult("factory", fRes[i].returnData);
        if (fac && fac !== ethers.ZeroAddress) {
          activeVenues.push({ ...venues[i], address: venues[i].address.toLowerCase(), factory: fac.toLowerCase() });
        }
      }
    }

    const queries = [];
    for (let i = 0; i < reserves.length; i++) {
      for (let j = i + 1; j < reserves.length; j++) {
        const aLow = reserves[i].address.toLowerCase();
        const bLow = reserves[j].address.toLowerCase();
        const t0 = aLow < bLow ? aLow : bLow;
        const t1 = aLow < bLow ? bLow : aLow;
        for (const v of activeVenues) {
          for (const fee of v.fees || [100, 500, 3000]) {
            queries.push({
              t0,
              t1,
              venue: v,
              fee,
              callData: v3FactoryIface.encodeFunctionData("getPool", [t0, t1, fee])
            });
          }
        }
      }
    }

    const pRes = await this.chunkedAggregate3(
      queries.map((q) => ({ target: q.venue.factory, allowFailure: true, callData: q.callData })),
      110
    );

    const foundPools = [];
    for (let i = 0; i < queries.length; i++) {
      const r = pRes[i];
      if (!r || !r.success || !r.returnData || r.returnData.length < 66) continue;
      const [poolAddr] = v3FactoryIface.decodeFunctionResult("getPool", r.returnData);
      if (poolAddr && poolAddr !== ethers.ZeroAddress) {
        foundPools.push({ ...queries[i], poolAddr: poolAddr.toLowerCase() });
      }
    }

    if (foundPools.length === 0) return 0;

    // Check slot0 and liquidity for all found pools in 1 Multicall3 batch
    const stateCalls = [];
    for (const fp of foundPools) {
      stateCalls.push({ target: fp.poolAddr, allowFailure: true, callData: SLOT0_CALLDATA });
      stateCalls.push({ target: fp.poolAddr, allowFailure: true, callData: LIQUIDITY_CALLDATA });
    }
    const stateRes = await this.chunkedAggregate3(stateCalls, 120);

    let liquidCount = 0;
    for (let i = 0; i < foundPools.length; i++) {
      const s0 = stateRes[i * 2];
      const liqR = stateRes[i * 2 + 1];
      if (!s0 || !s0.success || !s0.returnData || s0.returnData.length < 66) continue;
      if (!liqR || !liqR.success || !liqR.returnData || liqR.returnData.length < 66) continue;
      const sqrtP = BigInt(s0.returnData.slice(0, 66));
      const [liq] = v3PoolIface.decodeFunctionResult("liquidity", liqR.returnData);
      const liquidity = BigInt(liq);
      if (sqrtP > 0n && liquidity > 1000n) {
        const fp = foundPools[i];
        const pk = `${fp.t0}-${fp.t1}`;
        if (!this.pairPoolsMap.has(pk)) this.pairPoolsMap.set(pk, []);
        this.pairPoolsMap.get(pk).push({
          router: fp.venue.address,
          fee: fp.fee,
          venueName: fp.venue.name,
          poolAddr: fp.poolAddr,
          liquidity
        });
        liquidCount++;
      }
    }

    // Sort each pair's pools by low fee + high liquidity
    for (const [, list] of this.pairPoolsMap.entries()) {
      list.sort((a, b) => {
        if (a.fee !== b.fee) return a.fee - b.fee;
        return b.liquidity > a.liquidity ? 1 : -1;
      });
    }

    return liquidCount;
  }

  getCandidateSwapPools(colAddr, debtAddr, defaultRouter) {
    const pk = this.pairKey(colAddr, debtAddr);
    const indexed = this.pairPoolsMap.get(pk);
    if (indexed && indexed.length > 0) {
      return indexed.slice(0, 4);
    }
    return [
      { router: defaultRouter.toLowerCase(), fee: 500, venueName: "UniV3" },
      { router: defaultRouter.toLowerCase(), fee: 3000, venueName: "UniV3" },
      { router: defaultRouter.toLowerCase(), fee: 100, venueName: "UniV3" }
    ];
  }

  /**
   * Builds candidate single-hop and WETH/USDC 2-hop DEX routes for Morpho Blue collateral -> loanToken swaps.
   */
  getMorphoSwapRoutes(colAddr, loanAddr, defaultRouter, bridgeTokens = []) {
    const routes = [];
    const cLow = colAddr.toLowerCase();
    const lLow = loanAddr.toLowerCase();

    // 1. Direct single-hop pools (sorted by deepest liquidity & lowest fee)
    const directPools = this.getCandidateSwapPools(cLow, lLow, defaultRouter);
    for (const sp of directPools) {
      routes.push({
        swapRouter1: sp.router,
        swapFee1: sp.fee,
        bridgeToken: ethers.ZeroAddress,
        swapRouter2: ethers.ZeroAddress,
        swapFee2: 0,
        venueLabel: `${sp.venueName}(${sp.fee / 100}bps)`
      });
    }

    // 2. 2-Hop routes via WETH / USDC bridge tokens
    for (const br of bridgeTokens) {
      const bLow = br.toLowerCase();
      if (bLow === cLow || bLow === lLow) continue;
      const leg1 = this.pairPoolsMap.get(this.pairKey(cLow, bLow));
      const leg2 = this.pairPoolsMap.get(this.pairKey(bLow, lLow));
      const hop1 = leg1 && leg1.length > 0 ? leg1[0] : { router: defaultRouter.toLowerCase(), fee: 500, venueName: "UniV3" };
      const hop2 = leg2 && leg2.length > 0 ? leg2[0] : { router: defaultRouter.toLowerCase(), fee: 500, venueName: "UniV3" };
      routes.push({
        swapRouter1: hop1.router,
        swapFee1: hop1.fee,
        bridgeToken: bLow,
        swapRouter2: hop2.router,
        swapFee2: hop2.fee,
        venueLabel: `2Hop:${hop1.venueName}->${hop2.venueName}`
      });
    }

    return routes;
  }

  /**
   * Discovers on-chain Chainlink Aggregator addresses used by Aave v3 Oracle so we can detect AnswerUpdated events in 0ms!
   */
  async discoverOracleAggregators(aavePoolAddr, reserves) {
    try {
      const p1 = await this.chunkedAggregate3([
        { target: aavePoolAddr.toLowerCase(), allowFailure: true, callData: aavePoolProvIface.encodeFunctionData("ADDRESSES_PROVIDER", []) }
      ]);
      if (!p1[0] || !p1[0].success) return [];
      const [addrProv] = aavePoolProvIface.decodeFunctionResult("ADDRESSES_PROVIDER", p1[0].returnData);

      const p2 = await this.chunkedAggregate3([
        { target: addrProv.toLowerCase(), allowFailure: true, callData: addrProvIface.encodeFunctionData("getPriceOracle", []) }
      ]);
      if (!p2[0] || !p2[0].success) return [];
      const [oracleAddr] = addrProvIface.decodeFunctionResult("getPriceOracle", p2[0].returnData);

      const srcCalls = reserves.map((r) => ({
        target: oracleAddr.toLowerCase(),
        allowFailure: true,
        callData: oracleIface.encodeFunctionData("getSourceOfAsset", [r.address.toLowerCase()])
      }));
      const srcRes = await this.chunkedAggregate3(srcCalls, 30);
      const proxies = [];
      for (const sr of srcRes) {
        if (sr && sr.success && sr.returnData && sr.returnData.length >= 66) {
          const [src] = oracleIface.decodeFunctionResult("getSourceOfAsset", sr.returnData);
          if (src && src !== ethers.ZeroAddress) proxies.push(src.toLowerCase());
        }
      }

      const aggCalls = [];
      for (const px of proxies) {
        aggCalls.push({ target: px, allowFailure: true, callData: clProxyIface.encodeFunctionData("aggregator", []) });
        aggCalls.push({ target: px, allowFailure: true, callData: clProxyIface.encodeFunctionData("ASSET_TO_USD_AGGREGATOR", []) });
      }
      const aggRes = await this.chunkedAggregate3(aggCalls, 40);
      const emitSet = new Set();
      const subProxies = [];
      for (let i = 0; i < proxies.length; i++) {
        const rAgg = aggRes[i * 2];
        const rCapo = aggRes[i * 2 + 1];
        if (rAgg && rAgg.success && rAgg.returnData && rAgg.returnData.length >= 66) {
          const [agg] = clProxyIface.decodeFunctionResult("aggregator", rAgg.returnData);
          if (agg && agg !== ethers.ZeroAddress) emitSet.add(agg.toLowerCase());
        } else if (rCapo && rCapo.success && rCapo.returnData && rCapo.returnData.length >= 66) {
          const [subPx] = clProxyIface.decodeFunctionResult("ASSET_TO_USD_AGGREGATOR", rCapo.returnData);
          if (subPx && subPx !== ethers.ZeroAddress) subProxies.push(subPx.toLowerCase());
        }
      }
      if (subProxies.length > 0) {
        const subCalls = subProxies.map((sp) => ({
          target: sp,
          allowFailure: true,
          callData: clProxyIface.encodeFunctionData("aggregator", [])
        }));
        const subRes = await this.chunkedAggregate3(subCalls, 30);
        for (const sr of subRes) {
          if (sr && sr.success && sr.returnData && sr.returnData.length >= 66) {
            const [agg] = clProxyIface.decodeFunctionResult("aggregator", sr.returnData);
            if (agg && agg !== ethers.ZeroAddress) emitSet.add(agg.toLowerCase());
          }
        }
      }
      if (emitSet.size === 0) {
        for (const px of proxies) emitSet.add(px);
      }
      // Cap at 10 emitting aggregators so PublicNode/1RPC eth_getLogs never returns 403 Forbidden (max 10 addresses)
      this.oracleEmitAddresses = Array.from(emitSet).slice(0, 10);
      return this.oracleEmitAddresses;
    } catch (e) {
      return [];
    }
  }

  /**
   * Smart Multi-Asset Pair Resolver:
   * Fetches all collateral and debt positions of `user` via 1 Multicall3 call and selects the highest-value (collateral, debt) pair that has a verified on-chain V3 swap pool!
   */
  async resolveSmartLiquidationPlan(dataProviderAddr, reserves, user, defaultRouter) {
    const colPositions = [];
    const debtPositions = [];

    try {
      const calls = reserves.map((r) => ({
        target: dataProviderAddr.toLowerCase(),
        allowFailure: true,
        callData: dataIface.encodeFunctionData("getUserReserveData", [r.address.toLowerCase(), user.toLowerCase()])
      }));
      const results = await this.chunkedAggregate3(calls, 30);

      for (let i = 0; i < reserves.length; i++) {
        const res = results[i];
        if (!res || !res.success || !res.returnData || res.returnData === "0x") continue;
        const r = reserves[i];
        const d = dataIface.decodeFunctionResult("getUserReserveData", res.returnData);
        const colBal = d[0];
        const totalDebt = d[2] + d[1];
        if (colBal > 0n && d[8]) {
          const colUsd = Number(ethers.formatUnits(colBal, r.decimals)) * r.approxUsd;
          colPositions.push({ reserve: r, balance: colBal, usd: colUsd });
        }
        if (totalDebt > 0n) {
          const debtUsd = Number(ethers.formatUnits(totalDebt, r.decimals)) * r.approxUsd;
          debtPositions.push({ reserve: r, balance: totalDebt, usd: debtUsd });
        }
      }
    } catch (e) {}

    colPositions.sort((a, b) => b.usd - a.usd);
    debtPositions.sort((a, b) => b.usd - a.usd);

    if (colPositions.length === 0 || debtPositions.length === 0) {
      return {
        unliquidatable: true,
        collateralAsset: ethers.ZeroAddress,
        collateralSymbol: "NONE",
        debtAsset: ethers.ZeroAddress,
        debtSymbol: "NONE",
        exactDebtAmount: 0n,
        debtToCover: 0n,
        swapPools: [],
        ts: Date.now()
      };
    }

    // Pick highest-value (col, debt) pair that has an indexed direct V3 pool!
    let chosenCol = colPositions[0].reserve;
    let chosenDebt = debtPositions[0].reserve;
    let exactDebtAmount = debtPositions[0].balance;

    let foundDirectPoolPair = false;
    for (const cp of colPositions) {
      for (const dp of debtPositions) {
        if (cp.reserve.address.toLowerCase() === dp.reserve.address.toLowerCase()) continue;
        const pk = this.pairKey(cp.reserve.address, dp.reserve.address);
        if (this.pairPoolsMap.has(pk) && this.pairPoolsMap.get(pk).length > 0) {
          chosenCol = cp.reserve;
          chosenDebt = dp.reserve;
          exactDebtAmount = dp.balance;
          foundDirectPoolPair = true;
          break;
        }
      }
      if (foundDirectPoolPair) break;
    }

    const swapPools = this.getCandidateSwapPools(chosenCol.address, chosenDebt.address, defaultRouter);

    return {
      collateralAsset: chosenCol.address.toLowerCase(),
      collateralSymbol: chosenCol.symbol,
      debtAsset: chosenDebt.address.toLowerCase(),
      debtSymbol: chosenDebt.symbol,
      exactDebtAmount,
      debtToCover: exactDebtAmount / 2n,
      swapPools,
      ts: Date.now()
    };
  }

  /**
   * Morpho Blue Isolated Markets Scanner (Base & Arbitrum):
   * Harvests active Morpho Blue (marketId, borrower) pairs from Borrow events and evaluates exact LLTV Health Factors via Multicall3!
   */
  async scanMorphoBluePositions(morphoAddr, provider, trackedMap, defaultRouter = null, bridgeTokens = []) {
    if (!morphoAddr) return { count: 0, minHf: 999, underwater: [] };
    const morphoIface = new ethers.Interface([
      "event Borrow(bytes32 indexed id, address caller, address indexed onBehalf, address indexed receiver, uint256 assets, uint256 shares)",
      "function idToMarketParams(bytes32 id) view returns (address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)",
      "function position(bytes32 id, address user) view returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral)",
      "function market(bytes32 id) view returns (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)"
    ]);
    const morphoOracleIface = new ethers.Interface(["function price() view returns (uint256)"]);

    try {
      const curBlk = await provider.getBlockNumber();
      if (!this.morphoBackfillCursor) this.morphoBackfillCursor = curBlk;
      const logs = await provider
        .getLogs({
          address: morphoAddr,
          topics: [ethers.id("Borrow(bytes32,address,address,address,uint256,uint256)")],
          fromBlock: Math.max(0, curBlk - 950),
          toBlock: curBlk
        })
        .catch(() => []);
      if (trackedMap.size < 80 && this.morphoBackfillCursor > 1000) {
        const step = this.chainId === 42161 ? 9500 : 950;
        const bTo = this.morphoBackfillCursor - 1;
        const bFrom = Math.max(0, bTo - step);
        this.morphoBackfillCursor = bFrom;
        const olderLogs = await provider
          .getLogs({
            address: morphoAddr,
            topics: [ethers.id("Borrow(bytes32,address,address,address,uint256,uint256)")],
            fromBlock: bFrom,
            toBlock: bTo
          })
          .catch(() => []);
        for (const ol of olderLogs) logs.push(ol);
      }

      for (const l of logs) {
        if (l.topics && l.topics.length >= 3) {
          const marketId = l.topics[1];
          const borrower = "0x" + l.topics[2].slice(26).toLowerCase();
          const key = `${marketId}:${borrower}`;
          if (!trackedMap.has(key) && trackedMap.size < 120) {
            trackedMap.set(key, { marketId, borrower });
          }
        }
      }

      const entries = Array.from(trackedMap.values());
      if (entries.length === 0) return { count: 0, minHf: 999, underwater: [] };

      const uniqueMarketIds = Array.from(new Set(entries.map((e) => e.marketId)));
      const mCalls = [];
      for (const id of uniqueMarketIds) {
        mCalls.push({ target: morphoAddr, allowFailure: true, callData: morphoIface.encodeFunctionData("idToMarketParams", [id]) });
        mCalls.push({ target: morphoAddr, allowFailure: true, callData: morphoIface.encodeFunctionData("market", [id]) });
      }
      const mRes = await this.chunkedAggregate3(mCalls, 60);
      const marketMeta = new Map();
      const oracleCalls = [];
      const oracleMarketIds = [];

      for (let i = 0; i < uniqueMarketIds.length; i++) {
        const id = uniqueMarketIds[i];
        const rParams = mRes[i * 2];
        const rMkt = mRes[i * 2 + 1];
        if (!rParams || !rParams.success || !rMkt || !rMkt.success) continue;
        try {
          const mp = morphoIface.decodeFunctionResult("idToMarketParams", rParams.returnData);
          const mk = morphoIface.decodeFunctionResult("market", rMkt.returnData);
          if (mp.oracle && mp.oracle !== ethers.ZeroAddress && mk.totalBorrowShares > 0n) {
            marketMeta.set(id, {
              loanToken: mp.loanToken.toLowerCase(),
              collateralToken: mp.collateralToken.toLowerCase(),
              oracle: mp.oracle.toLowerCase(),
              irm: mp.irm.toLowerCase(),
              lltv: BigInt(mp.lltv),
              totalBorrowAssets: BigInt(mk.totalBorrowAssets),
              totalBorrowShares: BigInt(mk.totalBorrowShares)
            });
            oracleCalls.push({ target: mp.oracle.toLowerCase(), allowFailure: true, callData: morphoOracleIface.encodeFunctionData("price", []) });
            oracleMarketIds.push(id);
          }
        } catch (e) {}
      }

      const oRes = await this.chunkedAggregate3(oracleCalls, 60);
      for (let i = 0; i < oracleMarketIds.length; i++) {
        const rO = oRes[i];
        if (rO && rO.success && rO.returnData && rO.returnData.length >= 66) {
          try {
            const [p] = morphoOracleIface.decodeFunctionResult("price", rO.returnData);
            const meta = marketMeta.get(oracleMarketIds[i]);
            if (meta) meta.price = BigInt(p);
          } catch (e) {}
        }
      }

      const posCalls = entries.map((e) => ({
        target: morphoAddr,
        allowFailure: true,
        callData: morphoIface.encodeFunctionData("position", [e.marketId, e.borrower])
      }));
      const posRes = await this.chunkedAggregate3(posCalls, 60);

      let minHf = 999;
      let activeCount = 0;
      const underwater = [];

      for (let i = 0; i < entries.length; i++) {
        const { marketId, borrower } = entries[i];
        const meta = marketMeta.get(marketId);
        const rP = posRes[i];
        if (!meta || !meta.price || !rP || !rP.success) continue;
        try {
          const pos = morphoIface.decodeFunctionResult("position", rP.returnData);
          const borrowShares = BigInt(pos.borrowShares);
          const collateral = BigInt(pos.collateral);
          if (borrowShares === 0n || collateral === 0n) {
            trackedMap.delete(`${marketId}:${borrower}`);
            continue;
          }
          const borrowedAssets = (borrowShares * meta.totalBorrowAssets) / meta.totalBorrowShares;
          if (borrowedAssets === 0n) continue;
          const maxBorrow = (((collateral * meta.price) / 10n ** 36n) * meta.lltv) / 10n ** 18n;
          const hf = Number((maxBorrow * 10000n) / borrowedAssets) / 10000;
          activeCount++;
          if (hf < minHf) minHf = hf;
          if (hf < 1.0) {
            const swapRoutes = defaultRouter
              ? this.getMorphoSwapRoutes(meta.collateralToken, meta.loanToken, defaultRouter, bridgeTokens)
              : [];
            underwater.push({
              marketId,
              borrower,
              hf,
              borrowShares,
              borrowedAssets,
              collateral,
              meta,
              swapRoutes
            });
          }
        } catch (e) {}
      }

      return { count: activeCount, minHf, underwater };
    } catch (e) {
      return { count: 0, minHf: 999, underwater: [] };
    }
  }
}

module.exports = {
  LiquidationV8Engine,
  ANSWER_UPDATED_TOPIC
};
