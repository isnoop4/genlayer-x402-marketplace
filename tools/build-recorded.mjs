// Builds docs/recorded.json from deployment.json and live-check-results.json.
// The page uses it for the "On-chain activity" timeline, the recorded checks
// and as the fallback listing data when the live read fails. The fuller state
// snapshot (purchases, tickets, escrow, verdicts) comes from tools/snapshot.mjs
// and is carried over unchanged. It contains only
// what those two files record: no key, no secret, nothing invented.
//   node tools/build-recorded.mjs
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readJson = async (name) => JSON.parse(await readFile(path.join(ROOT, name), "utf-8"));
const deployment = await readJson("deployment.json");
let live = null;
try { live = await readJson("live-check-results.json"); } catch { /* optional */ }

const isTx = (v) => typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);
const event = (label, t) => ({
  label: String(label),
  tx: isTx(t && t.tx) ? t.tx : null,
  status: String((t && t.status) || ""),
  execution: String((t && t.execution) || ""),
  refused: Boolean(t && t.refused === true),
});

const activity = [];
activity.push(event("Deploy the milestone-1 contract", deployment.deployStatus || { tx: deployment.deployTx }));
for (const [id, t] of Object.entries(deployment.seedTxs || {})) {
  const listing = (deployment.listings || []).find((l) => String(l.id) === String(id));
  activity.push(event(`create_listing #${id}${listing ? " — " + listing.title : ""}`, t));
}
const checks = [];
if (live && live.contract === deployment.contractAddress) {
  for (const [label, t] of Object.entries(live.transactions || {})) activity.push(event(label, t));
  for (const c of live.checks || []) {
    checks.push({ name: String(c.name), expect: String(c.expect || ""), pass: c.pass === true, http: Number.isInteger(c.http) ? c.http : null });
    // Ticket consumptions are sent by the gateway while it serves a request.
    if (c.consumption && isTx(c.consumption.tx)) activity.push(event(`consume_ticket — ${c.name}`, c.consumption));
    for (const r of c.requests || []) {
      if (isTx(r.consumptionTx)) activity.push({ label: `consume_ticket — ${c.name}`, tx: r.consumptionTx, status: "FINALIZED", execution: "FINISHED_WITH_RETURN", refused: false });
    }
  }
}
// One row per transaction hash.
const seen = new Set();
const unique = activity.filter((e) => (e.tx ? (seen.has(e.tx) ? false : (seen.add(e.tx), true)) : true));

// Keep the state snapshot written by tools/snapshot.mjs (same contract only).
let snapshot = null;
try {
  const previous = await readJson(path.join("docs", "recorded.json"));
  if (previous.contract === deployment.contractAddress && previous.snapshot) snapshot = previous.snapshot;
} catch { /* first build */ }

const recorded = {
  note: "Recorded from deployment.json and live-check-results.json by tools/build-recorded.mjs.",
  network: deployment.network,
  chainId: deployment.chainId,
  contract: deployment.contractAddress,
  deployer: deployment.deployer,
  deployedAt: deployment.deployedAt,
  disputeWindowSeconds: deployment.disputeWindowSeconds,
  listings: (deployment.listings || []).map((l) => ({ ...l, price_wei: String(BigInt(l.price_wei)) })),
  liveCheckStartedAt: live && live.contract === deployment.contractAddress ? live.startedAt : null,
  checks,
  activity: unique,
  ...(snapshot ? { snapshot } : {}),
};
await writeFile(path.join(ROOT, "docs", "recorded.json"), JSON.stringify(recorded, null, 2) + "\n");
console.log(`docs/recorded.json: ${recorded.listings.length} listings, ${unique.length} transactions, ${checks.length} checks (${checks.filter((c) => c.pass).length} pass)`);
