const { ethers } = require("hardhat");

async function main() {
  const [signer] = await ethers.getSigners();
  console.log("==================================================");
  console.log("☠️ MULTI-PROTOCOL LIQUIDATOR DEPLOYMENT");
  console.log("==================================================");
  console.log("Deployer / Owner Address:", signer.address);

  const balance = await ethers.provider.getBalance(signer.address);
  console.log("Deployer Balance:        ", ethers.formatEther(balance), "ETH");

  const BALANCER_VAULT = "0xBA12222222228d8Ba445958a75a0704d566BF2C8";

  console.log("\nDeploying MultiProtocolLiquidator contract...");
  const factory = await ethers.getContractFactory("MultiProtocolLiquidator");
  const contract = await factory.deploy(BALANCER_VAULT, signer.address);

  console.log("Deployment Tx Hash:", contract.deploymentTransaction().hash);
  console.log("Waiting for confirmation on Arbitrum One...");

  await contract.waitForDeployment();
  const contractAddress = await contract.getAddress();

  console.log("\n✅ SUCCESS! MultiProtocolLiquidator deployed to:", contractAddress);
  console.log("Arbiscan Link: https://arbiscan.io/address/" + contractAddress);
  console.log("Owner:        ", await contract.owner());
  console.log("Vault:        ", await contract.vault());
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Deployment Error:", err);
    process.exit(1);
  });
