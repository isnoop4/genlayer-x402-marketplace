// Deploy the Gen402 Milestone 1 contract to GenLayer studionet (chain 61999)
// and seed the 3 listings from data/listings.json. Fee-aware (genlayer-js 2.x).
//
// Usage:
//   PRIVATE_KEY=0x<studionet test key> node deploy/deploy.mjs
//   DISPUTE_WINDOW_SECONDS=86400   (default: 24 hours; allowed 60 .. 2592000)
//
// The key is read from the environment only and is never printed or written.
// Every transaction is sent once and waited to FINALIZED, one at a time.
// Output: deployment.json (public data only).
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EXPLORER, RPC_URL, accountOf, clientFor, readJson, requireKey, sleep, txInfo, waitFinalized, write } from "./lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const key = requireKey("PRIVATE_KEY");
const WINDOW = Number(process.env.DISPUTE_WINDOW_SECONDS || 86400);
const PAUSE_MS = Number(process.env.PAUSE_MS || 15000);
const client = clientFor(key);
const deployer = accountOf(key).address;
console.log("Deployer:", deployer, "· dispute window:", WINDOW, "s");

const out = { network: "studionet", chainId: 61999, rpc: RPC_URL, version: "milestone-1", deployer, disputeWindowSeconds: WINDOW };
const save = () => writeFile(path.join(ROOT, "deployment.json"), JSON.stringify(out, null, 2) + "\n");

const code = await readFile(path.join(ROOT, "contracts", "marketplace.py"), "utf-8");
const est = await client.estimateTransactionFees();
const fees = { distribution: est.distribution, feeValue: est.feeValue };
if (est.messageAllocations) fees.messageAllocations = est.messageAllocations;
const deployTx = await client.deployContract({ code, args: [WINDOW], fees });
console.log("deploy tx:", deployTx);
out.deployTx = deployTx;
await save();
const info = await waitFinalized(client, deployTx);
console.log(`deploy: ${info.status} / ${info.consensus} / ${info.execution}`);
if (info.execution !== "FINISHED_WITH_RETURN") throw new Error("deploy did not succeed");
// On fee-charging studionet the EVM receipt `to` is the consensus contract;
// the Intelligent Contract address is `to_address` of the GenLayer transaction.
const tx = await client.getTransaction({ hash: deployTx });
const contract = tx.to_address;
if (!/^0x[0-9a-fA-F]{40}$/.test(String(contract))) throw new Error("could not read to_address from the deploy transaction");
out.contractAddress = contract;
out.explorer = `${EXPLORER}/address/${contract}`;
out.deployStatus = info;
await save();
console.log("Contract:", contract);

await sleep(PAUSE_MS);
out.config = await readJson(client, contract, "get_config");
console.log("get_config:", JSON.stringify(out.config));
if (out.config.owner.toLowerCase() !== deployer.slice(2).toLowerCase()) throw new Error("owner read back does not match the deployer");

const listings = JSON.parse(await readFile(path.join(ROOT, "data", "listings.json"), "utf-8"));
out.seedTxs = {};
for (const l of listings) {
  await sleep(PAUSE_MS);
  const r = await write(client, contract, "create_listing", [l.title, l.description, l.data_url, l.model, BigInt(l.price_wei)]);
  out.seedTxs[l.id] = r;
  await save();
  console.log(`create_listing #${l.id} (${l.title}): ${r.tx} ${r.status}`);
}
await sleep(PAUSE_MS);
out.listings = await readJson(client, contract, "list_listings");
out.deployedAt = new Date().toISOString();
await save();
console.log(`Seeded ${out.listings.length} listings. Wrote deployment.json`);
void txInfo;
