// Buy metered credits for a listing on a deployed Gen402 contract.
// Fee-aware write; the Address argument of the read-back is a CalldataAddress.
// Usage:
//   CONTRACT=0x... PRIVATE_KEY=0x<studionet test key> node deploy/buy_credits.mjs [credits] [listing]
// Defaults: 10 credits for listing #2 (0.1 GEN each = 1 GEN). The payment is
// held in escrow by the contract for the dispute window.
// The key is read from the environment only and never printed or written.
import { accountOf, addr, clientFor, read, readJson, requireContract, requireKey, write } from "./lib.mjs";

const CONTRACT = requireContract();
const key = requireKey("PRIVATE_KEY");
const credits = Number(process.argv[2] || 10);
const listingId = Number(process.argv[3] || 2);
if (!Number.isInteger(credits) || credits < 1 || credits > 1000) { console.error("credits must be 1-1000"); process.exit(2); }

const client = clientFor(key);
const me = accountOf(key).address;
console.log("Account:", me);
const listing = JSON.parse(await read(client, CONTRACT, "get_listing", [listingId]));
if (Number(listing.model) !== 1) { console.error(`listing #${listingId} is not metered`); process.exit(2); }
const r = await write(client, CONTRACT, "buy_credits", [listingId, credits], BigInt(credits) * BigInt(listing.price_wei));
console.log(`buy_credits tx: ${r.tx}  ${r.status} / ${r.consensus} / ${r.execution}`);
console.log(`access #${listingId}:`, JSON.stringify(await readJson(client, CONTRACT, "get_access", [addr(me), listingId])));
