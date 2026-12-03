// Gen402 x402 gateway — plain Node.js (no framework).
//
//   GET  /data/:id                      no ticket           -> HTTP 402 + price
//   GET  /ticket/:ticketId              public ticket state (finalized)
//   GET  /data/:id  + X-Ticket, X-Ticket-Secret
//        -> the ticket must exist in FINALIZED contract state, be reserved
//           for this listing, be OPEN and not voided, and the secret must
//           hash to the commitment the buyer account stored on-chain. The
//           gateway then consumes the ticket on-chain and releases data only
//           after that consumption is FINALIZED. See gateway/core.js.
//
// A transaction hash, an address or a ticket id alone is NOT accepted as
// proof: all three are public on the explorer.
//
// Env:
//   PORT                 default 8787
//   CONTRACT_ADDRESS     Gen402 contract on studionet (0x...). If unset, the
//                        gateway runs in labelled DEMO mode against
//                        data/listings.json: it answers 402 with the price
//                        and releases no data at all.
//   RPC_URL              default https://studio.genlayer.com/api
//   GATEWAY_PRIVATE_KEY  studionet key of this gateway's own account. A
//                        seller names that account as the gateway of a
//                        listing (create_listing / set_listing_gateway); this
//                        process serves only those listings and answers 421
//                        for the rest. Required to consume tickets: without
//                        it every data request is refused. Needs a little
//                        GEN for protocol fees. Use a dedicated key, never a
//                        wallet that holds funds. Read from the environment
//                        only. Never commit it.
//   GATEWAY_ID           public origin of this gateway (default
//                        http://localhost:<PORT>).
import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createGateway } from "./core.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const PORT = Number(process.env.PORT || 8787);
const RPC_URL = process.env.RPC_URL || "https://studio.genlayer.com/api";
const CONTRACT_ADDRESS = (process.env.CONTRACT_ADDRESS || "").trim() || null;
const GATEWAY_PRIVATE_KEY = (process.env.GATEWAY_PRIVATE_KEY || "").trim() || null;
const GATEWAY_ID = (process.env.GATEWAY_ID || "").trim() || `http://localhost:${PORT}`;
const CHAIN_ID = 61999; // GenLayer studionet
const EXPLORER = "https://explorer-studio.genlayer.com/address";
const DEMO = !CONTRACT_ADDRESS;

const mirror = JSON.parse(await readFile(path.join(ROOT, "data", "listings.json"), "utf-8"));

let chainPromise = null; // lazy: genlayer-js is slow to load
function getChain() {
  if (!chainPromise) {
    chainPromise = import("./chain.js").then((m) => m.createStudionetChain({
      rpcUrl: RPC_URL,
      contractAddress: CONTRACT_ADDRESS,
      gatewayPrivateKey: GATEWAY_PRIVATE_KEY,
      log: (line) => console.log(line),
    }));
  }
  return chainPromise;
}

const gateway = createGateway({
  contractAddress: CONTRACT_ADDRESS,
  chainId: CHAIN_ID,
  gatewayId: GATEWAY_ID,
  demoMode: DEMO,
  gatewayAddress: async () => (DEMO || !GATEWAY_PRIVATE_KEY ? null : (await getChain()).gatewayAddress),
  chain: {
    getTicket: async (id) => (await getChain()).getTicket(id),
    canConsume: () => Boolean(GATEWAY_PRIVATE_KEY),
    consumeTicket: async (id, secret) => (await getChain()).consumeTicket(id, secret),
  },
  fetchUpstream: async (url) => {
    const r = await fetch(url, {
      headers: { "User-Agent": "Gen402-gateway/4.0", Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    });
    return { ok: r.ok, status: r.status, body: await r.text() };
  },
});

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "X-Ticket, X-Ticket-Secret, X-Payment, X-Buyer, Content-Type",
  "Access-Control-Expose-Headers":
    "X-Gen402-Reason, X-Gen402-Metered, X-Gen402-Consumption, X-Gen402-Calls-Left, X-Gen402-Buyer, X-Gen402-Ticket, PAYMENT-REQUIRED",
};

function send(res, status, obj, extraHeaders = {}) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "X-Content-Type-Options": "nosniff", ...CORS, ...extraHeaders });
  res.end(JSON.stringify(obj, null, 2));
}

// Listings are read from the contract and cached: Studio's public RPC allows
// about 30 requests a minute, and a paid request must spend them on the
// ticket check and the consumption, not on re-reading the catalogue.
// With a contract configured there is NO fallback to the local mirror: if the
// catalogue cannot be read and nothing is cached, the request fails.
const LISTINGS_TTL_MS = Number(process.env.LISTINGS_TTL_MS || 300000);
let cache = null; // { at, listings }
async function getListings({ withVerdicts = false } = {}) {
  if (DEMO) return mirror;
  const fresh = cache && Date.now() - cache.at < LISTINGS_TTL_MS;
  if (!fresh || (withVerdicts && !cache.verdicts)) {
    try {
      const chain = await getChain();
      const listings = JSON.parse(await chain.read("list_listings", []));
      let verdicts = false;
      if (withVerdicts) {
        for (const l of listings) {
          try {
            const v = await chain.read("get_verdict", [l.id]);
            if (v) l.verdict = JSON.parse(v);
          } catch { /* verdict not set yet */ }
        }
        verdicts = true;
      }
      cache = { at: Date.now(), listings, verdicts };
    } catch (e) {
      console.error("contract list_listings failed:", String(e.message).split("\n")[0]);
      if (!cache) throw new Error("catalogue unavailable");
    }
  }
  return cache.listings;
}

const STATIC = {
  "/": ["frontend/index.html", "text/html; charset=utf-8"],
  "/index.html": ["frontend/index.html", "text/html; charset=utf-8"],
  "/render.js": ["docs/render.js", "text/javascript; charset=utf-8"],
  "/app.js": ["frontend/app.js", "text/javascript; charset=utf-8"],
};

const ROUTES = ["GET /", "GET /listings", "GET /ticket/:ticketId", "GET /data/:id", "POST /verify/:id", "GET /health"];

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    const [, route, param] = url.pathname.split("/");

    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS);
      return res.end();
    }

    if (STATIC[url.pathname]) {
      const [file, type] = STATIC[url.pathname];
      res.writeHead(200, {
        "Content-Type": type,
        "X-Content-Type-Options": "nosniff",
        // The page builds its DOM with textContent only; this is a second line of defence.
        "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'unsafe-inline'; img-src 'none'; object-src 'none'; base-uri 'none'",
      });
      return res.end(await readFile(path.join(ROOT, file)));
    }

    if (url.pathname === "/listings") {
      const all = await getListings({ withVerdicts: true });
      const account = DEMO || !GATEWAY_PRIVATE_KEY ? null : (await getChain()).gatewayAddress;
      const listings = [];
      for (const l of all) listings.push({ ...l, served_here: await gateway.servesListing(l) });
      return send(res, 200, {
        contract: CONTRACT_ADDRESS,
        explorer: CONTRACT_ADDRESS ? `${EXPLORER}/${CONTRACT_ADDRESS}` : null,
        chainId: CHAIN_ID,
        demoMode: DEMO,
        gateway: GATEWAY_ID,
        gatewayAccount: account,
        ticketsEnabled: !DEMO && Boolean(GATEWAY_PRIVATE_KEY),
        listings,
      });
    }

    if (route === "ticket" && param) {
      if (!/^[1-9][0-9]{0,17}$/.test(param)) return send(res, 400, { error: "ticket id must be a positive integer" });
      if (DEMO) return send(res, 503, { error: "demo mode: no contract is configured" });
      const t = await (await getChain()).getTicket(Number(param));
      if (!t) return send(res, 404, { error: "no finalized ticket with that id" });
      // Public fields only (they are public on-chain anyway). Never a secret.
      return send(res, 200, { id: t.id, listing_id: t.listing_id, buyer: `0x${t.buyer}`, state: t.state, usable: t.usable === true, metered: t.metered === true }, { "Cache-Control": "no-store" });
    }

    if (route === "data" && param) {
      const id = Number(param);
      const listing = Number.isInteger(id) ? (await getListings()).find((l) => l.id === id) : null;
      if (!listing) return send(res, 404, { error: "listing not found" });
      const out = await gateway.handleData({ listing, headers: req.headers });
      if (out.raw !== undefined) {
        res.writeHead(out.status, { "Content-Type": "application/json; charset=utf-8", "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", ...CORS, ...out.headers });
        return res.end(out.raw);
      }
      return send(res, out.status, out.body, out.headers);
    }

    if (route === "verify" && param && req.method === "POST") {
      if (DEMO || !GATEWAY_PRIVATE_KEY) {
        return send(res, 400, { error: "verify needs CONTRACT_ADDRESS + GATEWAY_PRIVATE_KEY" });
      }
      const hash = await (await getChain()).verifyDelivery(Number(param));
      return send(res, 200, { tx: hash, note: "verify_delivery submitted; wait for consensus, then GET /listings for the verdict" });
    }

    if (url.pathname === "/health") {
      return send(res, 200, { ok: true, contract: CONTRACT_ADDRESS, demoMode: DEMO, ticketsEnabled: !DEMO && Boolean(GATEWAY_PRIVATE_KEY) });
    }

    return send(res, 404, { error: "not found", routes: ROUTES });
  } catch (e) {
    console.error(String(e && e.message ? e.message : e).split("\n")[0]);
    if (res.headersSent) return res.end();
    const unavailable = e && e.message === "catalogue unavailable";
    return send(res, unavailable ? 503 : 500, { error: unavailable ? "catalogue unavailable: the contract could not be read" : "internal error" });
  }
});

server.listen(PORT, () => {
  console.log(`Gen402 gateway on http://localhost:${PORT} (id ${GATEWAY_ID})`);
  console.log(`Contract: ${CONTRACT_ADDRESS || "(none — DEMO mode, no data is released)"}`);
  console.log(`RPC: ${RPC_URL}  chain: ${CHAIN_ID}`);
  console.log(`Tickets: ${GATEWAY_PRIVATE_KEY ? "enabled (gateway key present)" : "REFUSED (no GATEWAY_PRIVATE_KEY)"}`);
});
