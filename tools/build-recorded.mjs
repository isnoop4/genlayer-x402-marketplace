// Builds docs/recorded.json for the Milestone 2 contract from deployment.json,
// live-check-results.json and (if present) deployment.test.json. The page uses
// it for the "On-chain activity" timeline, the recorded checks and as the
// fallback state when the live read fails. The state snapshot written by
// tools/snapshot.mjs (same contract only) is carried over unchanged, so run
// tools/snapshot.mjs first. No network, no key; only what those files record.
//   node tools/build-recorded.mjs
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildRecorded, sameAddress } from "../deploy/v2-helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readJson = async (name) => JSON.parse(await readFile(path.join(ROOT, name), "utf-8"));
const optional = async (name) => { try { return await readJson(name); } catch { return null; } };

const deployment = await readJson("deployment.json");
const live = await optional("live-check-results.json");
const testDeployment = await optional("deployment.test.json");
const previous = await optional(path.join("docs", "recorded.json"));
const snapshot = previous && sameAddress(previous.contract, deployment.contractAddress) && previous.snapshot ? previous.snapshot : null;

const recorded = buildRecorded({ deployment, live, snapshot, testDeployment });
await writeFile(path.join(ROOT, "docs", "recorded.json"), JSON.stringify(recorded, null, 2) + "\n");
console.log(`docs/recorded.json: contract ${recorded.contract}, ${recorded.listings.length} listings, ${recorded.activity.length} transactions, ${recorded.checks.length} checks (${recorded.checks.filter((c) => c.pass).length} pass)`
  + `${recorded.testInstance ? ", test instance " + recorded.testInstance : ""}${snapshot ? "" : " — NO state snapshot: run tools/snapshot.mjs, then this again"}`);
if (live && !recorded.liveCheckStartedAt) console.log("note: live-check-results.json is not a finished milestone-2 run against this deployment, so its checks were left out");
