import { configVariable, defineConfig } from "hardhat/config";
import hardhatToolboxMochaEthers from "@nomicfoundation/hardhat-toolbox-mocha-ethers";

// Sepolia (DEPLOYMENT_READINESS B2): the RPC URL, the deployer key and the Etherscan key are configuration
// variables, read from the encrypted Hardhat keystore (`npx hardhat keystore set SEPOLIA_RPC_URL` ...) or the
// environment only when a Sepolia task actually needs them; local builds and tests never ask for them.
export default defineConfig({
  plugins: [hardhatToolboxMochaEthers],
  solidity: {
    version: "0.8.28",
    // Build the unmodified OpenZeppelin ERC-2771 forwarder from node_modules so it can be deployed
    // as is (no wrapper contract, no admin or upgrade code added).
    npmFilesToBuild: ["@openzeppelin/contracts/metatx/ERC2771Forwarder.sol"],
    settings: {
      optimizer: { enabled: true, runs: 200 },
    },
  },
  networks: {
    sepolia: {
      type: "http",
      chainType: "l1",
      url: configVariable("SEPOLIA_RPC_URL"),
      accounts: [configVariable("SEPOLIA_DEPLOYER_PRIVATE_KEY")],
    },
  },
  verify: {
    etherscan: { apiKey: configVariable("ETHERSCAN_API_KEY") },
  },
});
