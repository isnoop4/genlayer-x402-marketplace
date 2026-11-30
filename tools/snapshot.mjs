// Reads the public state of the deployed contract (read-only, throwaway
// account, no key, no transaction) and stores it in docs/recorded.json as
// `snapshot`. The page shows this snapshot, labelled with its timestamp,
// whenever the live read from studionet fails.
//   node tools/snapshot.mjs
// Reads are sequential and paced: studionet answers about 30 requests a minute.
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hexToBytes } from "viem";
import { createClient, createAccount, generatePrivateKey } from "genlayer-js";
import { studionet } from "genlayer-js/chains";
import { CalldataAddress } from "genlayer-js/types";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FILE = path.join(ROOT, "docs", "recorded.json");
const PAUSE_MS = Number(process.env.PAUSE_MS || 2500);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const recorded = JSON.parse(await readFile(FILE, "utf-8"));
const CONTRACT = recorded.contract;
const client = createClient({ chain: studionet, account: createAccount(generatePrivateKey()) });

let calls = 0;
async function read(functionName, args = []) {
  if (calls++) await sleep(PAUSE_MS);
  return client.readContract({ address: CONTRACT, functionName, args });
}
const json = async (fn, args) => { const raw = await read(fn, args); return raw ? JSON.parse(raw) : null; };

const listings = await json("list_listings");
if (!Array.isArray(listings) || !listings.length) throw new Error("no listings returned");
const config = await json("get_config");
const snapshot = {
  readAt: new Date().toISOString(),
  config,
  contract_balance: String(await read("contract_balance")),
  listings: listings.map((l) => ({ ...l, price_wei: String(BigInt(l.price_wei)) })),
  verdicts: {},
  escrow: [],
  purchases: [],
  tickets: [],
};
for (const l of listings) snapshot.verdicts[String(l.id)] = await json("get_verdict", [l.id]);
const sellers = [...new Set(listings.map((l) => String(l.seller || "")).filter((s) => /^[0-9a-fA-F]{40}$/.test(s)))];
for (const seller of sellers) {
  snapshot.escrow.push({ seller, escrow: await json("seller_escrow", [new CalldataAddress(hexToBytes("0x" + seller))]) });
}
for (let id = Number(config.tickets); id >= 1; id--) snapshot.tickets.push(await json("get_ticket", [id]));
for (let id = Number(config.purchases); id >= 1; id--) snapshot.purchases.push(await json("get_purchase", [id]));

recorded.snapshot = snapshot;
await writeFile(FILE, JSON.stringify(recorded, null, 2) + "\n");
console.log(`snapshot at ${snapshot.readAt}: ${snapshot.listings.length} listings, ${snapshot.purchases.length} purchases, ${snapshot.tickets.length} tickets, ${snapshot.escrow.length} sellers, ${calls} reads`);
