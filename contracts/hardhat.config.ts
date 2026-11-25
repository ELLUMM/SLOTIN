import { defineConfig } from "hardhat/config";
import hardhatToolboxMochaEthers from "@nomicfoundation/hardhat-toolbox-mocha-ethers";

// Sepolia network config is added at the testnet deployment stage.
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
});
