// Gen402 gateway core — the access decision, with every outside dependency
// injected so it can be tested without a network (see tests/gateway.test.mjs).
//
// Milestone 2: every listing names its own gateway account on-chain, and the
// contract lets only that account consume the listing's tickets. A gateway
// therefore serves only the listings that name its own account; for any other
// listing it answers 421 and points at the listing's gateway. It never takes a
// ticket or a secret for a listing it cannot consume.
//
// The gateway keeps NO proof state of its own. What unlocks a paid request is
// a call ticket in the contract:
//
//   1. The buyer reserves calls on-chain, from the buyer account:
//      reserve_calls(listing, sha256(secret)). The contract takes the calls
//      out of the buyer's credits and creates one single-use ticket per
//      commitment. Only the buyer knows the 32-byte secret.
//   2. The request carries X-Ticket (the ticket id) and X-Ticket-Secret.
//      The gateway reads the ticket from FINALIZED contract state and
//      checks: it exists, it is for this listing, it is OPEN, no refund
//      voided it, and sha256(secret) equals the stored commitment.
//   3. The gateway calls consume_ticket(ticket, secret). The contract checks
//      the secret again and refuses a ticket that is not OPEN. Data is
//      released only after that transaction is FINALIZED with a successful
//      result. No gateway key, a failed, reverted or unfinalized
//      consumption: no data.
//
// A ticket id, a transaction hash and an address are public and unlock
// nothing. Replay is refused by the contract, not by gateway memory, so it
// holds across gateway restarts and across several gateway instances.
// Requests for the same ticket run one at a time inside one gateway.
import { createHash } from "node:crypto";

const TICKET_RE = /^[1-9][0-9]{0,17}$/;
const SECRET_RE = /^(0x)?[0-9a-fA-F]{64}$/;
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS_RE = /^[0-9a-f]{40}$/;

// "0xAbC..." / "abc..." / null -> 40 lower-case hex, or null if not an address.
export function addressKey(value) {
  if (typeof value !== "string") return null;
  const clean = value.trim().replace(/^0x/i, "").toLowerCase();
  return ADDRESS_RE.test(clean) ? clean : null;
}

// http(s) origin a listing publishes for its gateway, or null.
export function publicGatewayUrl(value) {
  if (typeof value !== "string" || value === "") return null;
  let u;
  try { u = new URL(value); } catch { return null; }
  return u.protocol === "http:" || u.protocol === "https:" ? value : null;
}

// Reasons can carry upstream / RPC error text. Make them safe to put in an
// HTTP header: one line of printable ASCII, capped.
export function headerSafe(value, max = 300) {
  return String(value === null || value === undefined ? "" : value)
    .replace(/[^\x20-\x7e]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

// sha256 over the 32 raw secret bytes, lower-case hex: the ticket commitment.
export function commitmentOf(secretHex) {
  const clean = String(secretHex).replace(/^0x/i, "").toLowerCase();
  return createHash("sha256").update(Buffer.from(clean, "hex")).digest("hex");
}

// Refuse upstream URLs that are not plain public http(s). A seller chooses
// data_url, and the gateway fetches it server-side.
export function isPublicHttpUrl(value) {
  let u;
  try { u = new URL(String(value)); } catch { return false; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return false;
  if (host.includes(":")) return false; // IPv6 literal
  const m = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
  }
  return true;
}

export function x402Body({ listing, contract, chainId, gatewayId }) {
  const gatewayAccount = addressKey(listing.gateway);
  const windowSeconds = Number.isSafeInteger(Number(listing.dispute_window)) && Number(listing.dispute_window) > 0
    ? Number(listing.dispute_window) : null;
  return {
    x402Version: 1,
    error: "Payment Required",
    accepts: [
      {
        scheme: "exact",
        network: `eip155:${chainId}`,
        asset: "GEN",
        amount: String(listing.price_wei),
        payTo: contract || "0x0000000000000000000000000000000000000000",
        description: `${listing.title} — ${listing.price_human || listing.price_wei + " wei"}`,
        mimeType: "application/json",
        maxTimeoutSeconds: 300,
        extra: {
          contract,
          listingId: listing.id,
          model: listing.model_name || ["paywall", "metered", "subscription"][listing.model],
          gateway: publicGatewayUrl(listing.gateway_url) || gatewayId,
          gatewayAccount: gatewayAccount ? `0x${gatewayAccount}` : null,
          disputeWindowSeconds: windowSeconds,
          howToPay:
            "Call buy_access(listingId) for paywall/subscription or buy_credits(listingId, credits) for metered, with value = price, and wait for finalization. The payment is held in escrow for this listing's dispute window.",
          howToReserve:
            "Make a random 32-byte secret, call reserve_calls(listingId, sha256(secret) as 64 hex) from the buyer account (several commitments, comma-separated, reserve several calls), and wait for finalization. The call returns the ticket ids.",
          howToRequest:
            "GET /data/<listingId> with X-Ticket: <ticket id> and X-Ticket-Secret: 0x<secret>. One ticket is one call. A transaction hash, an address or a ticket id alone is not accepted as proof.",
        },
      },
    ],
  };
}

export function createGateway(deps) {
  const {
    contractAddress,
    chainId,
    gatewayId,
    // { getTicket(id) -> ticket | null   (FINALIZED state),
    //   canConsume() -> bool,
    //   consumeTicket(id, secretHex) -> { finalized, success, hash, callsLeft, rejected, reason } }
    chain,
    fetchUpstream, // (url) => { ok, status, body }
    demoMode = false,
    // () => this gateway's own account ("0x..."), or null when it has no key.
    // When it is known, a listing that names another gateway is not served.
    gatewayAddress = () => null,
  } = deps;

  const locks = new Map(); // "<ticket id>" -> tail promise

  function payRequired(listing, reason) {
    return {
      status: 402,
      headers: { "PAYMENT-REQUIRED": "x402", "X-Gen402-Reason": headerSafe(reason) },
      body: x402Body({ listing, contract: contractAddress, chainId, gatewayId }),
    };
  }
  const refuse = (status, reason) => ({
    status,
    headers: { "X-Gen402-Reason": headerSafe(reason) },
    body: { error: headerSafe(reason) },
  });
  const short = (e) => String(e && e.message ? e.message : e).slice(0, 200);

  // Run fn after every earlier request for the same key has finished.
  function withLock(key, fn) {
    const tail = locks.get(key) || Promise.resolve();
    const run = tail.then(fn, fn);
    const settled = run.then(() => {}, () => {});
    locks.set(key, settled);
    settled.then(() => { if (locks.get(key) === settled) locks.delete(key); });
    return run;
  }

  async function serve(listing, ticketId, secretHex) {
    // 1. The ticket, from finalized contract state. Read inside the lock, so
    //    a second request for the same ticket sees what the first one left.
    let ticket;
    try {
      ticket = await chain.getTicket(ticketId);
    } catch (e) {
      return refuse(502, `contract read failed: ${short(e)}`);
    }
    if (!ticket) {
      return refuse(401, "unknown ticket: no finalized reservation with that id; reserve_calls must be FINALIZED first");
    }
    if (Number(ticket.listing_id) !== Number(listing.id)) {
      return refuse(401, "ticket was reserved for a different listing");
    }
    if (ticket.state === "CONSUMED") {
      return refuse(401, "ticket already consumed (replay rejected); reserve a new call");
    }
    if (ticket.state !== "OPEN") {
      return refuse(401, `ticket is ${headerSafe(ticket.state, 20)}, not open`);
    }
    if (ticket.usable !== true) {
      return payRequired(listing, "ticket was voided by a refund; nothing is reserved for it any more");
    }
    // 2. Proof of buyer control: the secret behind the commitment that the
    //    buyer account put on-chain. The ticket id alone is public.
    if (commitmentOf(secretHex) !== String(ticket.commit).toLowerCase()) {
      return refuse(401, "wrong ticket secret: this request does not come from the buyer who reserved the ticket");
    }
    if (!chain.canConsume()) {
      return refuse(503, "this gateway has no key to consume tickets on-chain, so no data can be released");
    }
    if (!isPublicHttpUrl(listing.data_url)) {
      return refuse(502, "listing source is not a public http(s) URL; nothing fetched, ticket not consumed");
    }

    // 3. Fetch first and HOLD the body: a dead upstream must not cost a call.
    let upstream;
    try {
      upstream = await fetchUpstream(listing.data_url);
    } catch (e) {
      return refuse(502, `upstream fetch failed: ${short(e)}; ticket not consumed`);
    }
    if (!upstream || !upstream.ok) {
      return refuse(502, `upstream returned ${upstream ? upstream.status : "nothing"}; ticket not consumed`);
    }

    // 4. Consume on-chain; release only after FINALIZED + success.
    let used;
    try {
      used = await chain.consumeTicket(ticketId, secretHex);
    } catch (e) {
      return refuse(502, `ticket consumption failed: ${short(e)}; no data released`);
    }
    if (!used || used.finalized !== true || used.success !== true) {
      const why = used && used.reason ? used.reason : "not finalized with a successful result";
      const r = used && used.rejected
        ? refuse(401, `ticket consumption rejected by the contract: ${why}; no data released`)
        : refuse(502, `ticket consumption failed: ${why}; no data released`);
      if (used && used.hash) r.headers["X-Gen402-Consumption"] = used.hash;
      return r;
    }
    const headers = {
      "X-Gen402-Buyer": headerSafe(`0x${ticket.buyer}`, 42),
      "X-Gen402-Ticket": String(ticketId),
      "X-Gen402-Metered": ticket.metered ? "one reserved call consumed on-chain, FINALIZED" : "paywall ticket consumed on-chain, FINALIZED",
      "X-Gen402-Consumption": used.hash,
    };
    if (used.callsLeft !== undefined && used.callsLeft !== null) headers["X-Gen402-Calls-Left"] = String(used.callsLeft);
    return { status: 200, headers, raw: upstream.body };
  }

  // Does this listing name this gateway? { ok } or { ok: false, response }.
  async function ownership(listing) {
    if (demoMode) return { ok: true };
    let own;
    try { own = addressKey(await gatewayAddress()); } catch (e) {
      return { ok: false, response: refuse(502, `this gateway's own account could not be read: ${short(e)}`) };
    }
    if (!own) return { ok: true }; // no key: 402 still answers, tickets are refused below with 503
    const named = addressKey(listing.gateway);
    if (!named) {
      return { ok: false, response: refuse(502, "this listing names no gateway account on-chain; nothing is served and no ticket is consumed") };
    }
    if (named === own) return { ok: true };
    const where = publicGatewayUrl(listing.gateway_url);
    const reason = `listing ${Number(listing.id)} is served by gateway 0x${named}, not by this gateway (0x${own}); the contract lets only that account consume its tickets`
      + (where ? `; ask ${where}` : "");
    const response = refuse(421, reason);
    response.body.listingGateway = { account: `0x${named}`, url: where };
    response.body.thisGateway = `0x${own}`;
    return { ok: false, response };
  }

  async function handleData({ listing, headers }) {
    const h = headers || {};
    const ticket = h["x-ticket"];
    const secret = h["x-ticket-secret"];
    // Before anything else: a secret sent to the wrong gateway is never used.
    const mine = await ownership(listing);
    if (!mine.ok) return mine.response;
    if (!ticket && !secret) {
      const tx = h["x-payment"];
      if (tx || h["x-buyer"] || h["x-signature"]) {
        return payRequired(listing,
          (tx && TX_HASH_RE.test(String(tx)) ? "a transaction hash and an address are public and are not accepted as proof; " : "")
          + "reserve a call on-chain and present its ticket and secret");
      }
      return payRequired(listing, "no ticket presented");
    }
    if (typeof ticket !== "string" || !TICKET_RE.test(ticket)) return refuse(401, "X-Ticket is missing or malformed");
    if (typeof secret !== "string" || !SECRET_RE.test(secret)) return refuse(401, "X-Ticket-Secret is missing or malformed (0x + 64 hex)");
    if (demoMode) {
      return refuse(503, "demo mode: no contract is configured, so tickets cannot be checked and no data is released");
    }
    const secretHex = "0x" + secret.replace(/^0x/i, "").toLowerCase();
    return withLock(ticket, () => serve(listing, Number(ticket), secretHex));
  }

  return {
    handleData,
    servesListing: async (listing) => (await ownership(listing)).ok,
    // test / health visibility only
    _activeLocks: () => locks.size,
  };
}
