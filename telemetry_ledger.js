// algoteknik unified PnL & telemetry ledger
const fs = require("fs");
const path = require("path");

const PNL_LEDGER_FILE = process.env.PNL_LEDGER_PATH || path.resolve("/root/crypto/pnl_ledger.jsonl");
const SPREAD_LEDGER_FILE = process.env.SPREAD_LEDGER_PATH || path.resolve("/root/crypto/spread_history.jsonl");

class TelemetryLedger {
  constructor(defaultChainId = 42161) {
    this.chainId = defaultChainId;
    this.lastHourlySample = 0;
  }

  recordStrikeAttempt(data) {
    try {
      const record = {
        ts: Date.now(),
        iso: new Date().toISOString(),
        event: "STRIKE_ATTEMPT",
        chainId: data.chainId || this.chainId,
        botName: data.botName || "triangular-bot",
        routeName: data.routeName,
        loanAmount: data.loanAmount ? data.loanAmount.toString() : "0",
        decimals: data.decimals || 6,
        estGas: data.estGas ? data.estGas.toString() : "0",
        txHash: data.txHash || null,
        maxFeePerGas: data.maxFeePerGas ? data.maxFeePerGas.toString() : "0",
        maxPriorityFeePerGas: data.maxPriorityFeePerGas ? data.maxPriorityFeePerGas.toString() : "0",
        mode: data.mode || "normal"
      };
      this._appendJsonl(PNL_LEDGER_FILE, record);
    } catch (e) {}
  }

  recordStrikeResult(data) {
    try {
      const record = {
        ts: Date.now(),
        iso: new Date().toISOString(),
        event: "STRIKE_RESULT",
        chainId: data.chainId || this.chainId,
        botName: data.botName || "triangular-bot",
        txHash: data.txHash,
        status: data.status, // 1 = success, 0 = revert, -1 = timeout/dropped
        blockNumber: data.blockNumber || null,
        gasUsed: data.gasUsed ? data.gasUsed.toString() : null,
        effectiveGasPrice: data.effectiveGasPrice ? data.effectiveGasPrice.toString() : null,
        gasCostWei: data.gasCostWei ? data.gasCostWei.toString() : null,
        gasCostUsd: data.gasCostUsd || null,
        netProfitWei: data.netProfitWei ? data.netProfitWei.toString() : null,
        netProfitUsd: data.netProfitUsd || null,
        errorReason: data.errorReason || null
      };
      this._appendJsonl(PNL_LEDGER_FILE, record);
    } catch (e) {}
  }

  recordSpreadSample(data) {
    try {
      const now = Date.now();
      // Record periodic snapshot sample every 30 seconds per bot
      if (now - this.lastHourlySample < 30000 && !data.force) return;
      this.lastHourlySample = now;

      const record = {
        ts: now,
        iso: new Date().toISOString(),
        chainId: data.chainId || this.chainId,
        botName: data.botName,
        scanCount: data.scanCount,
        bestSpreadBps: data.bestSpreadBps,
        bestRouteName: data.bestRouteName,
        loanAmount: data.loanAmount ? data.loanAmount.toString() : "0",
        decimals: data.decimals || 6,
        routesCount: data.routesCount || 0
      };
      this._appendJsonl(SPREAD_LEDGER_FILE, record);
    } catch (e) {}
  }

  _appendJsonl(filePath, obj) {
    try {
      const dir = path.dirname(filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(filePath, JSON.stringify(obj) + "\n", "utf8");
    } catch (e) {}
  }
}

const defaultLedger = new TelemetryLedger();

module.exports = {
  TelemetryLedger,
  telemetry: defaultLedger
};
