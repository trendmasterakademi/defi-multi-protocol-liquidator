const { ethers } = require("ethers");
const fs = require("fs");
const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });

const BALANCER_VAULT = "0xBA12222222228d8Ba445958a75a0704d566BF2C8";

const TARGET_CHAINS = [
  {
    key: "polygon",
    name: "Polygon PoS",
    chainId: 137,
    rpc: "process.env.RPC_URL || "https://rpc.ankr.com/eth"",
    explorer: "https://polygonscan.com/address/"
  },
  {
    key: "optimism",
    name: "Optimism Mainnet",
    chainId: 10,
    rpc: "process.env.RPC_URL || "https://rpc.ankr.com/eth"",
    explorer: "https://optimistic.etherscan.io/address/"
  }
];

async function main() {
  const artifactPath = path.resolve(__dirname, "../artifacts/contracts/MultiProtocolLiquidator.sol/MultiProtocolLiquidator.json");
  const artifact = JSON.parse(fs.readFileSync(artifactPath, "utf8"));
  const deployedAddresses = {};

  console.log("======================================================================");
  console.log("🚀 MULTIPROTOCOL LIQUIDATOR v2 DEPLOYMENT (POLYGON & OPTIMISM)");
  console.log("======================================================================");

  for (const chain of TARGET_CHAINS) {
    console.log(`\n⚡ Deploying Liquidator v2 to ${chain.name} (Chain ID: ${chain.chainId})...`);
    const net = new ethers.Network(chain.key, chain.chainId);
    const provider = new ethers.JsonRpcProvider(chain.rpc, net, { staticNetwork: net });
    const wallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider);

    const balBefore = await provider.getBalance(wallet.address);
    console.log(`   Wallet Balance Before: ${ethers.formatEther(balBefore)} native`);

    const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, wallet);

    let deployTx;
    if (chain.chainId === 137) {
      const fee = await provider.getFeeData();
      const prio = fee.maxPriorityFeePerGas ? (fee.maxPriorityFeePerGas * 150n) / 100n : ethers.parseUnits("40", "gwei");
      const base = fee.gasPrice || ethers.parseUnits("300", "gwei");
      const maxFee = ((base * 200n) / 100n) + prio;
      console.log(`   Polygon Gas: prio=${ethers.formatUnits(prio, "gwei")} Gwei, maxFee=${ethers.formatUnits(maxFee, "gwei")} Gwei`);
      deployTx = await factory.deploy(BALANCER_VAULT, wallet.address, {
        maxPriorityFeePerGas: prio,
        maxFeePerGas: maxFee
      });
    } else {
      deployTx = await factory.deploy(BALANCER_VAULT, wallet.address);
    }

    console.log(`   Deploy Tx Hash:        ${deployTx.deploymentTransaction().hash}`);
    await deployTx.waitForDeployment();

    const address = await deployTx.getAddress();
    deployedAddresses[chain.key] = address;
    console.log(`   ✅ Deployed Liquidator v2 Addr: ${address}`);
    console.log(`   Explorer:                      ${chain.explorer}${address}`);

    const balAfter = await provider.getBalance(wallet.address);
    const spent = balBefore - balAfter;
    console.log(`   Wallet Balance After:          ${ethers.formatEther(balAfter)} native (Spent: ${ethers.formatEther(spent)})`);
  }

  console.log("\n======================================================================");
  console.log("✅ LIQUIDATOR V2 ADDRESSES (POLYGON & OPTIMISM):");
  console.log(JSON.stringify(deployedAddresses, null, 2));
  console.log("======================================================================");

  // Auto-update deployments.json across local workspaces
  const depPaths = [
    path.resolve(__dirname, "../deployments.json"),
    path.resolve(__dirname, "../../Triangular_Arbitrage/deployments.json"),
    path.resolve(__dirname, "../../Mempool_Engine/deployments.json"),
    path.resolve(__dirname, "../../CEX_DEX_Radar/deployments.json")
  ];

  for (const depPath of depPaths) {
    if (fs.existsSync(depPath)) {
      const depData = JSON.parse(fs.readFileSync(depPath, "utf8"));
      depData.updatedAt = new Date().toISOString();
      if (deployedAddresses.polygon) {
        depData.contracts.multiProtocolLiquidator.polygon.version = "v2.0";
        depData.contracts.multiProtocolLiquidator.polygon.address = deployedAddresses.polygon;
        depData.contracts.multiProtocolLiquidator.polygon.morphoBlue = "0x1bF0c2541F820E775182832f06c0B7Fc27A25f67";
        depData.contracts.multiProtocolLiquidator.polygon.uniV4WooFiHub = "0x2e3168A7d1b083D5Cd91EC0AA00c3bcB2d0090Bb";
        depData.contracts.multiProtocolLiquidator.polygon.protocols = ["AAVE_V3", "COMPOUND", "MORPHO_BLUE"];
      }
      if (deployedAddresses.optimism) {
        depData.contracts.multiProtocolLiquidator.optimism.version = "v2.0";
        depData.contracts.multiProtocolLiquidator.optimism.address = deployedAddresses.optimism;
        depData.contracts.multiProtocolLiquidator.optimism.morphoBlue = "0xce95AfbB8EA029495c66020883F87aaE8864AF92";
        depData.contracts.multiProtocolLiquidator.optimism.uniV4WooFiHub = "0xD195846320dDa37a58375e1BcD85C5c394D6f3cf";
        depData.contracts.multiProtocolLiquidator.optimism.protocols = ["AAVE_V3", "COMPOUND", "MORPHO_BLUE"];
      }
      fs.writeFileSync(depPath, JSON.stringify(depData, null, 2), "utf8");
      console.log(`✅ Updated canonical registry: ${depPath}`);
    }
  }

  process.exit(0);
}

main().catch((err) => {
  console.error("Deployment failed:", err);
  process.exit(1);
});
