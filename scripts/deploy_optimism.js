const { ethers } = require("hardhat");

async function main() {
  const [signer] = await ethers.getSigners();
  console.log("==================================================");
  console.log("☠️ MULTI-PROTOCOL LIQUIDATOR DEPLOYMENT (OPTIMISM)");
  console.log("==================================================");
  console.log("Deployer Address:", signer.address);

  const balance = await ethers.provider.getBalance(signer.address);
  console.log("Deployer Balance:", ethers.formatEther(balance), "ETH");

  const BALANCER_VAULT = "0xBA12222222228d8Ba445958a75a0704d566BF2C8";

  console.log("\nDeploying MultiProtocolLiquidator contract to Optimism...");
  const factory = await ethers.getContractFactory("MultiProtocolLiquidator");
  const contract = await factory.deploy(BALANCER_VAULT, signer.address);

  console.log("Deployment Tx Hash:", contract.deploymentTransaction().hash);
  console.log("Waiting for confirmation on Optimism...");

  await contract.waitForDeployment();
  const contractAddress = await contract.getAddress();

  console.log("\n✅ SUCCESS! MultiProtocolLiquidator deployed to Optimism:", contractAddress);
  console.log("Optimism Etherscan Link: https://optimistic.etherscan.io/address/" + contractAddress);
  console.log("Owner:        ", await contract.owner());
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Deployment Error:", err);
    process.exit(1);
  });
