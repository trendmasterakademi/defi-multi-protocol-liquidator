# Multi-Protocol Flash-Loan Liquidation Engine

Zero-upfront-capital DeFi liquidation smart contract (`MultiProtocolLiquidator.sol`) and real-time multi-L2 borrower health-factor monitoring engine supporting **Aave v3, Compound v3 (Comet), Radiant, and Moonwell**.

## Atomic Liquidation Flow

```mermaid
sequenceDiagram
    autonumber
    participant Daemon as Health-Factor Monitor
    participant Liq as MultiProtocolLiquidator.sol
    participant Flash as Balancer v2 Flash Vault
    participant Lending as Lending Market (Aave v3 / Compound / Moonwell)
    participant DEX as Uniswap v3 Collateral Router
    Daemon->>Liq: executeLiquidation(protocolId, borrower, debtAsset, collateralAsset, debtToCover)
    Liq->>Flash: Borrow debtAsset via Flash Loan
    Liq->>Lending: liquidateCall() -> Receive discounted collateral
    Liq->>DEX: Swap seized collateral -> debtAsset
    Liq->>Flash: Repay flash-loan principal
    Liq-->>Daemon: Transfer liquidation bonus spread to treasury
```

## Highlights

- **Protocol-Agnostic Adapter Layer:** Unified Solidity interface (`ILiquidationProtocols.sol`) routing debt repayment and collateral seizure across Aave-style and Compound/Moonwell markets.
- **Zero Principal Exposure:** Every liquidation executes inside a single atomic transaction; unprofitable slippage or front-run state changes revert cleanly without capital loss.
- **Deterministic Test Suite:** Includes mock lending pools, flash vaults, and DEX routers for full local Hardhat verification.

```bash
npm install
cp .env.example .env
npx hardhat test
```

## License

MIT License.
