/**
 * Re-checks deployments/<network>.career.json (or CAREER_RECORD_OUT) against the chain and the consent
 * policy file. Exit code 1 on any failure.
 *
 * Usage: npm run verify:career:local
 */
import { network } from "hardhat";
import { careerRecordPath, consentPolicyHash, readCareerRecord, verifyCareerDeployment } from "./lib/career-deployment.js";
import { printResults } from "./lib/deployment.js";

const connection = await network.create();
const { ethers, networkName } = connection;
const file = careerRecordPath(networkName);
console.log(`Verifying ${file} on ${networkName}:`);
const ok = printResults(await verifyCareerDeployment(ethers.provider, await readCareerRecord(file), await consentPolicyHash()));
await connection.close();
if (!ok) process.exitCode = 1;
