// Deploy the Gen402 Milestone 2 contract to GenLayer studionet (chain 61999).
// Fee-aware (genlayer-js 2.x), one transaction at a time, resumable.
//
//   production instance (deploys and seeds data/listings.json):
//     PRIVATE_KEY=... EXPECTED_DEPLOYER=0x... GATEWAY_ADDRESS=seller node deploy/deploy.mjs
//   test instance (deploys only; the live check creates its own listings there):
//     PRIVATE_KEY=... EXPECTED_DEPLOYER=0x... INSTANCE=test node deploy/deploy.mjs
//
// Environment:
//   PRIVATE_KEY              studionet test key of the deployer. Read from the
//                            environment only; never printed, never written.
//   EXPECTED_DEPLOYER        required. The address derived from PRIVATE_KEY must
//                            equal it, checked BEFORE anything is sent.
//   INSTANCE                 production (default) | test
//   GATEWAY_ADDRESS          production only, required: `seller` (the seller
//                            account serves its own listings; no extra key
//                            exists) or the 0x address of a gateway account
//   GATEWAY_URL              public origin of that gateway ("" if not live yet)
//   DISPUTE_WINDOW_SECONDS   window of the seeded listings (default 86400; 3600 .. 2592000)
//
// Output (public data only): deployment.json, or deployment.test.json for the
// test instance. Progress is kept in deploy-v2.<instance>.state.local.json
// (transaction hashes only, git-ignored): running the same command again
// confirms a transaction that was already sent instead of sending it again —
// it never deploys twice. Exit codes as in deploy/live-check-v2.mjs.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { A, ConfigError, ZERO_ADDRESS, fileStore, isAddress, isKey, openJournal, sameAddress, sendOnce, succeeded } from "./v2-helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STOP_ERRORS = new Set(["RateLimitError", "PendingError", "UnknownOutcomeError", "ConfigError"]);
export const TEST_LABEL = "test instance: target of the scripted live check, not the marketplace";

export function readSettings(env, deriveAddress) {
  const instance = (env.INSTANCE || "production").trim();
  if (instance !== "production" && instance !== "test") throw new ConfigError("INSTANCE must be production or test");
  const key = (env.PRIVATE_KEY || "").trim();
  if (!isKey(key)) throw new ConfigError("PRIVATE_KEY env must be 0x + 64 hex (a studionet test key; read from the environment only, never printed or written)");
  const expected = (env.EXPECTED_DEPLOYER || "").trim();
  if (!isAddress(expected)) throw new ConfigError("EXPECTED_DEPLOYER env is required: the 0x address the deploy must come from");
  const deployer = deriveAddress(key);
  if (!sameAddress(deployer, expected)) {
    throw new ConfigError(`The key in PRIVATE_KEY belongs to ${deployer}, not to EXPECTED_DEPLOYER ${expected}. Nothing was sent.`);
  }
  const settings = { instance, key, deployer };
  if (instance === "production") {
    const raw = (env.GATEWAY_ADDRESS || "").trim();
    if (raw !== "seller" && !isAddress(raw)) throw new ConfigError("GATEWAY_ADDRESS env must be `seller` or the 0x address of the gateway account for the seeded listings");
    settings.gateway = raw === "seller" ? ZERO_ADDRESS : raw;
    settings.gatewayIsSeller = raw === "seller" || sameAddress(raw, ZERO_ADDRESS) || sameAddress(raw, deployer);
    settings.gatewayUrl = (env.GATEWAY_URL || "").trim();
    if (settings.gatewayUrl && !/^https?:\/\/\S+$/.test(settings.gatewayUrl)) throw new ConfigError("GATEWAY_URL must be empty or an http(s) URL");
    settings.window = Number(env.DISPUTE_WINDOW_SECONDS || 86400);
    if (!Number.isInteger(settings.window) || settings.window < 3600 || settings.window > 2592000) throw new ConfigError("DISPUTE_WINDOW_SECONDS must be 3600 .. 2592000");
  }
  return settings;
}

// chain: adapter from deploy/studio-chain.mjs (or a test double with
// deploy / at / nonce / wait / readJson).
export async function runDeploy({ chain, settings, journal, code, listings = [], save = () => {}, log = console.log }) {
  const { instance, key, deployer } = settings;
  const out = { network: "studionet", chainId: 61999, rpc: chain.rpcUrl, version: "milestone-2", instance, deployer };
  if (instance === "test") out.label = TEST_LABEL;
  else Object.assign(out, { seedGateway: settings.gatewayIsSeller ? deployer : settings.gateway, seedGatewayIsSeller: settings.gatewayIsSeller, seedGatewayUrl: settings.gatewayUrl, seedDisputeWindowSeconds: settings.window });

  const deployChain = { nonce: chain.nonce, wait: chain.wait, send: () => chain.deploy({ key, code, args: [] }) };
  const info = await sendOnce(journal, deployChain, "deploy", { from: deployer, fn: "deploy" }, log);
  out.deployTx = info.tx;
  if (!succeeded(info)) throw new Error(`deploy ${info.tx} ended ${info.status} / ${info.execution} / ${info.consensus}`);
  // On fee-charging studionet the EVM receipt `to` is the consensus contract;
  // the Intelligent Contract address is `to_address` of the GenLayer transaction.
  const contract = info.to_address;
  if (!isAddress(contract)) throw new Error("could not read to_address from the deploy transaction");
  out.contractAddress = contract;
  out.explorer = `${chain.explorer}/address/${contract}`;
  out.deployStatus = { tx: info.tx, status: info.status, consensus: info.consensus, execution: info.execution };
  save(out);
  log(`Contract (${instance}): ${contract}`);

  const live = chain.at(contract);
  out.config = await journal.memo("config", () => live.readJson("get_config", []));
  if (out.config.version !== "milestone-2") throw new Error("the deployed contract is not milestone-2");
  if (!sameAddress(out.config.deployer, deployer)) throw new Error("deployer read back does not match");

  if (instance === "production") {
    out.seedTxs = {};
    for (const l of listings) {
      const r = await sendOnce(journal, live, `seed:${l.id}`, {
        key, from: deployer, fn: "create_listing",
        args: [l.title, l.description, l.data_url, l.model, BigInt(l.price_wei), A(settings.gateway), settings.gatewayUrl, settings.window],
      }, log);
      out.seedTxs[l.id] = { tx: r.tx, status: r.status, consensus: r.consensus, execution: r.execution };
      save(out);
      if (!succeeded(r)) throw new Error(`create_listing #${l.id} ${r.tx} ended ${r.status} / ${r.execution}`);
      log(`create_listing #${l.id} (${l.title}): ${r.tx} ${r.status}`);
    }
    const market = await journal.memo("market", () => live.readJson("market_snapshot", []));
    out.listings = [...market.listings].map(({ verdict, ...l }) => l).sort((a, b) => Number(a.id) - Number(b.id));
    const titlesMatch = listings.every((l) => out.listings.some((x) => Number(x.id) === Number(l.id) && x.title === l.title && sameAddress(x.seller, deployer)));
    if (!titlesMatch || out.listings.length !== listings.length) throw new Error("the listings read back do not match data/listings.json");
  }
  out.deployedAt = journal.data.memo.deployedAt || journal.set("deployedAt", new Date().toISOString());
  save(out);
  return out;
}

async function main() {
  const { createStudioChain } = await import("./studio-chain.mjs");
  const { createAccount } = await import("genlayer-js");
  // Checked before any request is made.
  const settings = readSettings(process.env, (key) => createAccount(key).address);
  const { instance } = settings;
  const file = path.join(ROOT, instance === "test" ? "deployment.test.json" : "deployment.json");
  const journal = openJournal(fileStore(path.join(ROOT, `deploy-v2.${instance}.state.local.json`)), { instance, deployer: settings.deployer.toLowerCase() });
  const chain = createStudioChain({});
  console.log(`Deployer ${settings.deployer} (matches EXPECTED_DEPLOYER) · instance: ${instance}${journal.resumed ? " · RESUMING" : ""}`);
  if (instance === "production") {
    console.log(settings.gatewayIsSeller
      ? "Seeded listings: the seller account is its own gateway (no separate gateway key exists)."
      : `Seeded listings: gateway account ${settings.gateway}`);
  }
  const code = readFileSync(path.join(ROOT, "contracts", "marketplace.py"), "utf8");
  const listings = instance === "production" ? JSON.parse(readFileSync(path.join(ROOT, "data", "listings.json"), "utf8")) : [];
  const save = (out) => writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
  const out = await runDeploy({ chain, settings, journal, code, listings, save });
  console.log(`${instance} instance ${out.contractAddress}${instance === "production" ? ` · ${out.listings.length} listings seeded` : ""} · wrote ${path.basename(file)} · ${chain.guard.total} RPC requests`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(() => process.exit(0), (e) => {
    const stop = e && STOP_ERRORS.has(e.name);
    console.error(`\n${stop ? "STOPPED" : "ERROR"}: ${e && e.message ? e.message : e}`);
    if (stop && e.name !== "ConfigError") console.error("Progress is saved. Run the same command again to continue; nothing is retried automatically.");
    process.exit(stop ? e.exitCode : 1);
  });
}
