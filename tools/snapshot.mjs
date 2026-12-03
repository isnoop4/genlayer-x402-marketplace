// Reads the public state of the deployed Milestone 2 contract (read-only,
// throwaway account, no key, no transaction) and stores it in
// docs/recorded.json as `snapshot`. The page shows this snapshot, labelled
// with its timestamp, whenever the live read from studionet fails.
//   node tools/snapshot.mjs            (contract from deployment.json)
//   CONTRACT=0x... node tools/snapshot.mjs
// Two reads: market_snapshot() and recent_activity(20). Requests are paced
// under the Studio limit; a rate-limit answer stops the run (exit 3).
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isAddress, sameAddress, toRecordedSnapshot } from "../deploy/v2-helpers.mjs";
import { createStudioChain } from "../deploy/studio-chain.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FILE = path.join(ROOT, "docs", "recorded.json");
const readJsonFile = async (file) => JSON.parse(await readFile(file, "utf-8"));

try {
  let contract = (process.env.CONTRACT || "").trim();
  if (!contract) contract = (await readJsonFile(path.join(ROOT, "deployment.json"))).contractAddress;
  if (!isAddress(contract)) throw new Error("no contract address: set CONTRACT or deploy first (deployment.json)");
  const chain = createStudioChain({ contract });
  const market = await chain.readJson("market_snapshot", []);
  if (!market || !market.config || market.config.version !== "milestone-2") throw new Error(`${contract} is not a milestone-2 contract`);
  const activity = await chain.readJson("recent_activity", [20]);
  const snapshot = toRecordedSnapshot(market, activity, new Date().toISOString());

  let recorded = null;
  try { recorded = await readJsonFile(FILE); } catch { /* first snapshot */ }
  // A record of another contract is not carried over; build-recorded.mjs
  // fills in the rest for this one.
  if (!recorded || !sameAddress(recorded.contract, contract)) recorded = { contract, version: "milestone-2", checks: [], activity: [] };
  recorded.snapshot = snapshot;
  await writeFile(FILE, JSON.stringify(recorded, null, 2) + "\n");
  console.log(`snapshot of ${contract} at ${snapshot.readAt}: ${snapshot.listings.length} listings, ${snapshot.purchases.length} purchases, ${snapshot.tickets.length} tickets, ${snapshot.escrow.length} sellers, ${chain.guard.total} RPC requests`);
} catch (e) {
  console.error(`${e && e.name === "RateLimitError" ? "STOPPED" : "ERROR"}: ${e && e.message ? e.message : e}`);
  process.exit(e && e.exitCode ? e.exitCode : 1);
}
