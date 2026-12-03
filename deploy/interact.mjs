// Interact with a deployed Gen402 Milestone 1 contract on studionet.
// Fee-aware writes; Address arguments are passed as CalldataAddress.
//
// Usage:
//   CONTRACT=0x... PRIVATE_KEY=0x<studionet test key> node deploy/interact.mjs <command> [args]
//
// Commands (PRIVATE_KEY is the account that acts):
//   state                         config, listings, and this account's escrow
//   access <listing>              this account's access record
//   buy <listing>                 buy_access (paywall / subscription), pays the listing price
//   reserve <listing> <commitments>   reserve_calls; commitments = sha256 hex, comma-separated
//   ticket <ticket id>            public ticket state
//   release <ticket id>           give an unconsumed ticket back
//   verify <listing>              verify_delivery (validators fetch the source, LLM verdict)
//   refund <listing>              request_refund (needs a MISMATCH / UNREACHABLE verdict)
//   withdraw                      seller payout of everything out of dispute
//   set-gateway <listing id> <0x address> [url]   seller of the listing only
//   set-window <listing id> <seconds>             seller of the listing only
//
// The key is read from the environment only and never printed or written.
import { accountOf, addr, clientFor, read, readJson, requireContract, requireKey, write } from "./lib.mjs";

const CONTRACT = requireContract();
const key = requireKey("PRIVATE_KEY");
const client = clientFor(key);
const me = accountOf(key).address;
const [command = "state", a1, a2, a3] = process.argv.slice(2);
const id = () => { const n = Number(a1); if (!Number.isInteger(n) || n < 1) { console.error("give a positive integer id"); process.exit(2); } return n; };
const show = (label, value) => console.log(label, typeof value === "string" ? value : JSON.stringify(value, null, 2));
const done = (r) => console.log(`${r.tx}  ${r.status} / ${r.consensus} / ${r.execution}`);

console.log("Account:", me);
switch (command) {
  case "state": {
    show("config:", await readJson(client, CONTRACT, "get_config"));
    show("listings:", await readJson(client, CONTRACT, "list_listings"));
    show("my escrow as a seller:", await readJson(client, CONTRACT, "seller_escrow", [addr(me)]));
    break;
  }
  case "access":
    show(`access #${id()}:`, await readJson(client, CONTRACT, "get_access", [addr(me), id()]));
    show("refundable wei:", String(await read(client, CONTRACT, "refundable", [addr(me), id()])));
    break;
  case "buy": {
    const listing = JSON.parse(await read(client, CONTRACT, "get_listing", [id()]));
    done(await write(client, CONTRACT, "buy_access", [id()], BigInt(listing.price_wei)));
    show(`access #${id()}:`, await readJson(client, CONTRACT, "get_access", [addr(me), id()]));
    break;
  }
  case "reserve": {
    if (!a2) { console.error("usage: reserve <listing> <commitment[,commitment...]>"); process.exit(2); }
    done(await write(client, CONTRACT, "reserve_calls", [id(), a2]));
    for (const c of a2.split(",")) {
      console.log(`ticket for ${c.trim().slice(0, 12)}…: #${await read(client, CONTRACT, "find_ticket", [addr(me), c.trim()])}`);
    }
    break;
  }
  case "ticket":
    show(`ticket #${id()}:`, await read(client, CONTRACT, "get_ticket", [id()]) || "(none)");
    break;
  case "release":
    done(await write(client, CONTRACT, "release_ticket", [id()]));
    break;
  case "verify":
    done(await write(client, CONTRACT, "verify_delivery", [id()]));
    show("verdict:", await read(client, CONTRACT, "get_verdict", [id()]));
    break;
  case "refund":
    show("refundable wei before:", String(await read(client, CONTRACT, "refundable", [addr(me), id()])));
    done(await write(client, CONTRACT, "request_refund", [id()]));
    show(`access #${id()}:`, await readJson(client, CONTRACT, "get_access", [addr(me), id()]));
    break;
  case "withdraw":
    show("escrow before:", await readJson(client, CONTRACT, "seller_escrow", [addr(me)]));
    done(await write(client, CONTRACT, "withdraw", []));
    show("escrow after:", await readJson(client, CONTRACT, "seller_escrow", [addr(me)]));
    break;
  case "set-gateway":
    if (!/^0x[0-9a-fA-F]{40}$/.test(a2 || "")) { console.error("usage: set-gateway <listing id> <0x address> [public url]"); process.exit(2); }
    done(await write(client, CONTRACT, "set_listing_gateway", [id(), addr(a2), a3 || ""]));
    show(`listing #${id()}:`, await readJson(client, CONTRACT, "get_listing", [id()]));
    break;
  case "set-window": {
    const seconds = Number(a2);
    if (!Number.isInteger(seconds) || seconds < 3600 || seconds > 2592000) { console.error("usage: set-window <listing id> <seconds, 3600 .. 2592000>"); process.exit(2); }
    done(await write(client, CONTRACT, "set_listing_window", [id(), seconds]));
    show(`listing #${id()}:`, await readJson(client, CONTRACT, "get_listing", [id()]));
    break;
  }
  default:
    console.error(`unknown command: ${command}`);
    process.exit(2);
}
