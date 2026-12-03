// Focused checks for the gateway's access decision (gateway/core.js).
// No network: the chain is a small in-memory fake that behaves like the
// contract's ticket methods (reserve_calls / get_ticket / consume_ticket /
// request_refund), including the secret check done by the contract itself.
//   node --test tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { addressKey, createGateway, commitmentOf, headerSafe, isPublicHttpUrl, publicGatewayUrl, x402Body } from "../gateway/core.js";

const CONTRACT = "0x00000000000000000000000000000000000000c1";
const PAYWALL = { id: 1, title: "BTC", model: 0, price_wei: "1000000000000000000", data_url: "https://example.com/btc" };
const METERED = { id: 2, title: "Weather", model: 1, price_wei: "100000000000000000", data_url: "https://example.com/weather" };
const SUBSCRIPTION = { id: 3, title: "Brief", model: 2, price_wei: "2000000000000000000", data_url: "https://example.com/brief" };
const DATA = '{"secret":"paid data"}';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const newSecret = () => "0x" + randomBytes(32).toString("hex");
const newBuyer = () => randomBytes(20).toString("hex");
const sha = (secret) => createHash("sha256").update(Buffer.from(secret.slice(2), "hex")).digest("hex");

// Behaves like the contract. `credits` is "<buyer>:<listing>" -> calls left.
function fakeChain({ credits = {}, unlimited = [], hasKey = true, consume = "ok", delayMs = 15 } = {}) {
  const left = new Map(Object.entries(credits));
  const open = new Set(unlimited);
  const tickets = new Map(); // id -> ticket
  const epochs = new Map();  // "<buyer>:<listing>" -> epoch
  const consumed = [];       // ticket ids consumed on-chain
  const attempts = [];       // every consume_ticket transaction sent
  let nextId = 1;
  let inFlight = 0;
  let maxInFlight = 0;
  const epochOf = (k) => epochs.get(k) || 0;
  const chain = {
    left, tickets, consumed, attempts,
    maxInFlight: () => maxInFlight,
    // The buyer's own transaction. Throws like the contract when it reverts.
    reserve(buyer, listingId, secrets) {
      const k = `${buyer}:${listingId}`;
      const metered = !open.has(k);
      if (metered) {
        const n = left.get(k) || 0;
        if (n < secrets.length) throw new Error("Not enough calls left");
        left.set(k, n - secrets.length);
      }
      return secrets.map((s) => {
        const id = nextId; nextId += 1;
        tickets.set(id, { id, buyer, listing_id: listingId, commit: sha(s), state: "OPEN", metered, epoch: epochOf(k) });
        return id;
      });
    },
    refund(buyer, listingId) { const k = `${buyer}:${listingId}`; epochs.set(k, epochOf(k) + 1); left.set(k, 0); },
    getTicket: async (id) => {
      const t = tickets.get(id);
      if (!t) return null;
      return { ...t, usable: t.state === "OPEN" && t.epoch === epochOf(`${t.buyer}:${t.listing_id}`) };
    },
    canConsume: () => hasKey,
    consumeTicket: async (id, secret) => {
      attempts.push(id);
      inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
      await sleep(delayMs); // "waiting for finalization"
      inFlight -= 1;
      if (consume === "throw") throw new Error("rpc down");
      if (consume === "reverted") return { finalized: true, success: false, hash: "0x" + "ab".repeat(32), reason: "ended FINALIZED / FINISHED_WITH_ERROR / MAJORITY_AGREE" };
      if (consume === "not-finalized") return { finalized: false, success: false, hash: "0x" + "cd".repeat(32), reason: "did not finalize in time" };
      if (consume === "accepted-only") return { finalized: false, success: true, hash: "0x" + "ef".repeat(32), reason: "ACCEPTED, not FINALIZED" };
      const t = tickets.get(id);
      // The contract's own checks, independent of the gateway's.
      if (!t) return { finalized: false, success: false, rejected: true, reason: "Ticket not found" };
      if (t.state !== "OPEN") return { finalized: false, success: false, rejected: true, reason: "Ticket already consumed" };
      if (t.epoch !== epochOf(`${t.buyer}:${t.listing_id}`)) return { finalized: false, success: false, rejected: true, reason: "Ticket was voided by a refund" };
      if (sha(secret) !== t.commit) return { finalized: false, success: false, rejected: true, reason: "Wrong ticket secret" };
      t.state = "CONSUMED";
      consumed.push(id);
      return { finalized: true, success: true, hash: "0x" + randomBytes(32).toString("hex"), callsLeft: left.get(`${t.buyer}:${t.listing_id}`) || 0 };
    },
  };
  return chain;
}

function setup(chainOpts = {}, extra = {}) {
  const chain = typeof chainOpts.getTicket === "function" ? chainOpts : fakeChain(chainOpts);
  const upstream = { fetched: 0 };
  const gw = createGateway({
    contractAddress: CONTRACT, chainId: 61999, gatewayId: "https://gateway.test",
    chain,
    fetchUpstream: async () => { upstream.fetched += 1; return extra.upstream || { ok: true, status: 200, body: DATA }; },
    ...extra.deps,
  });
  return { gw, chain, upstream };
}

const hdr = (ticket, secret) => ({ "x-ticket": String(ticket), "x-ticket-secret": secret });
const released = (out) => out.raw !== undefined;

// Buyer with `n` credits on METERED who reserved `k` tickets.
function meteredBuyer(chain, n, k) {
  const buyer = newBuyer();
  chain.left.set(`${buyer}:2`, n);
  const secrets = Array.from({ length: k }, newSecret);
  const ids = chain.reserve(buyer, 2, secrets);
  return { buyer, secrets, ids };
}

// ---------------------------------------------------------------- no ticket
test("no ticket -> 402 with the x402 price and ticket instructions, no data", async () => {
  const { gw, upstream } = setup();
  const out = await gw.handleData({ listing: PAYWALL, headers: {} });
  assert.equal(out.status, 402);
  assert.equal(out.body.accepts[0].payTo, CONTRACT);
  assert.equal(out.body.accepts[0].amount, PAYWALL.price_wei);
  assert.match(out.body.accepts[0].extra.howToReserve, /reserve_calls/);
  assert.match(out.body.accepts[0].extra.howToRequest, /X-Ticket/);
  assert.ok(!released(out));
  assert.equal(upstream.fetched, 0);
});

test("public tx hash + buyer address alone (the first flow) -> 402, no data", async () => {
  const { gw, upstream } = setup({ unlimited: [`${newBuyer()}:1`] });
  const out = await gw.handleData({
    listing: PAYWALL,
    headers: { "x-payment": "0xe9dcb85e4e6194b0683ea9312253d33678561c4b930c7c4ae9e3f2b236a78f14", "x-buyer": "0x" + newBuyer() },
  });
  assert.equal(out.status, 402);
  assert.match(out.headers["X-Gen402-Reason"], /not accepted as proof/);
  assert.ok(!released(out));
  assert.equal(upstream.fetched, 0);
});

test("malformed ticket id or secret -> 401 before any chain read", async () => {
  const { gw, chain } = setup();
  let reads = 0;
  const real = chain.getTicket; chain.getTicket = async (id) => { reads += 1; return real(id); };
  for (const headers of [hdr("abc", newSecret()), hdr("0", newSecret()), hdr("-1", newSecret()), hdr("1", "0x1234"), hdr("1", "zz".repeat(32)), { "x-ticket": "1" }, { "x-ticket-secret": newSecret() }]) {
    const out = await gw.handleData({ listing: METERED, headers });
    assert.equal(out.status, 401);
    assert.ok(!released(out));
  }
  assert.equal(reads, 0);
});

// -------------------------------------------------------------- happy paths
test("metered: data is released only after the ticket's consumption is finalized", async () => {
  const chain = fakeChain();
  const { buyer, secrets, ids } = meteredBuyer(chain, 3, 1);
  const { gw } = setup(chain);
  assert.equal(chain.left.get(`${buyer}:2`), 2); // the call left the credits at reservation, on-chain
  const out = await gw.handleData({ listing: METERED, headers: hdr(ids[0], secrets[0]) });
  assert.equal(out.status, 200);
  assert.equal(out.raw, DATA);
  assert.match(out.headers["X-Gen402-Consumption"], /^0x[0-9a-f]{64}$/);
  assert.equal(out.headers["X-Gen402-Buyer"], `0x${buyer}`);
  assert.equal(out.headers["X-Gen402-Ticket"], String(ids[0]));
  assert.deepEqual(chain.consumed, ids);
});

test("paywall-once still works: a free ticket, consumed on-chain, then data", async () => {
  const buyer = newBuyer();
  const chain = fakeChain({ unlimited: [`${buyer}:1`] });
  const s = [newSecret(), newSecret()];
  const ids = chain.reserve(buyer, 1, s);
  const { gw } = setup(chain);
  for (let i = 0; i < 2; i += 1) {
    const out = await gw.handleData({ listing: PAYWALL, headers: hdr(ids[i], s[i]) });
    assert.equal(out.status, 200);
    assert.equal(out.raw, DATA);
    assert.match(out.headers["X-Gen402-Metered"], /paywall ticket/);
  }
  assert.doesNotThrow(() => chain.reserve(buyer, 1, [newSecret()])); // access is permanent
});

test("a secret without the 0x prefix, or in upper case, is the same secret", async () => {
  const chain = fakeChain();
  const { secrets, ids } = meteredBuyer(chain, 2, 2);
  const { gw } = setup(chain);
  assert.equal((await gw.handleData({ listing: METERED, headers: hdr(ids[0], secrets[0].slice(2)) })).status, 200);
  assert.equal((await gw.handleData({ listing: METERED, headers: hdr(ids[1], "0x" + secrets[1].slice(2).toUpperCase()) })).status, 200);
  assert.equal(commitmentOf(secrets[0]), sha(secrets[0]));
});

// ------------------------------------------------------------------- replay
test("FOCUSED replay: the same ticket works once, then is rejected", async () => {
  const chain = fakeChain();
  const { secrets, ids } = meteredBuyer(chain, 5, 1);
  const { gw, upstream } = setup(chain);
  const first = await gw.handleData({ listing: METERED, headers: hdr(ids[0], secrets[0]) });
  assert.equal(first.status, 200);
  const second = await gw.handleData({ listing: METERED, headers: hdr(ids[0], secrets[0]) });
  assert.equal(second.status, 401);
  assert.match(second.headers["X-Gen402-Reason"], /already consumed/);
  assert.ok(!released(second));
  assert.equal(upstream.fetched, 1);
  assert.equal(chain.consumed.length, 1);
});

test("FOCUSED replay: a fresh gateway instance (restart, no memory) still rejects a used ticket", async () => {
  const chain = fakeChain();
  const { secrets, ids } = meteredBuyer(chain, 5, 1);
  const a = setup(chain).gw;
  assert.equal((await a.handleData({ listing: METERED, headers: hdr(ids[0], secrets[0]) })).status, 200);
  const b = setup(chain).gw; // nothing carried over: the state is in the contract
  const again = await b.handleData({ listing: METERED, headers: hdr(ids[0], secrets[0]) });
  assert.equal(again.status, 401);
  assert.ok(!released(again));
});

test("FOCUSED replay: two gateway instances racing on one ticket -> the contract lets one through", async () => {
  const chain = fakeChain({ delayMs: 30 });
  const { secrets, ids } = meteredBuyer(chain, 5, 1);
  const a = setup(chain).gw;
  const b = setup(chain).gw;
  const outs = await Promise.all([
    a.handleData({ listing: METERED, headers: hdr(ids[0], secrets[0]) }),
    b.handleData({ listing: METERED, headers: hdr(ids[0], secrets[0]) }),
  ]);
  assert.equal(outs.filter(released).length, 1);
  const loser = outs.find((o) => !released(o));
  assert.equal(loser.status, 401);
  assert.match(loser.headers["X-Gen402-Reason"], /rejected by the contract/);
  assert.equal(chain.consumed.length, 1);
});

test("replay: a ticket for listing #2 cannot be used on listing #3", async () => {
  const chain = fakeChain();
  const { secrets, ids } = meteredBuyer(chain, 2, 1);
  const { gw } = setup(chain);
  const out = await gw.handleData({ listing: SUBSCRIPTION, headers: hdr(ids[0], secrets[0]) });
  assert.equal(out.status, 401);
  assert.match(out.headers["X-Gen402-Reason"], /different listing/);
  assert.equal(chain.attempts.length, 0);
});

// ------------------------------------------------------------ another buyer
test("FOCUSED other buyer: the ticket id is public; without the buyer's secret -> 401, no data, ticket intact", async () => {
  const chain = fakeChain();
  const { secrets, ids } = meteredBuyer(chain, 2, 1);
  const { gw, upstream } = setup(chain);
  const attackerSecret = newSecret();
  const out = await gw.handleData({ listing: METERED, headers: hdr(ids[0], attackerSecret) });
  assert.equal(out.status, 401);
  assert.match(out.headers["X-Gen402-Reason"], /wrong ticket secret/);
  assert.ok(!released(out));
  assert.equal(upstream.fetched, 0);
  assert.equal(chain.attempts.length, 0); // nothing was even sent to the chain
  // The failed attempt did not burn the real buyer's ticket.
  const real = await gw.handleData({ listing: METERED, headers: hdr(ids[0], secrets[0]) });
  assert.equal(real.status, 200);
});

test("FOCUSED other buyer: an attacker's own secret is useless against the buyer's ticket, and the attacker cannot reserve without credits", async () => {
  const chain = fakeChain();
  const victim = meteredBuyer(chain, 2, 1);
  const attacker = newBuyer();
  const mine = newSecret();
  assert.throws(() => chain.reserve(attacker, 2, [mine]), /Not enough calls left/);
  // attacker who DID buy on another listing presents that ticket here
  chain.left.set(`${attacker}:3`, 30);
  const [own] = chain.reserve(attacker, 3, [mine]);
  const { gw } = setup(chain);
  const cross = await gw.handleData({ listing: METERED, headers: hdr(own, mine) });
  assert.equal(cross.status, 401);
  const swap = await gw.handleData({ listing: METERED, headers: hdr(victim.ids[0], mine) });
  assert.equal(swap.status, 401);
  assert.equal(chain.consumed.length, 0);
});

test("other buyer: even a gateway that skipped its own check cannot consume with a wrong secret (contract refuses)", async () => {
  const chain = fakeChain();
  const { ids } = meteredBuyer(chain, 2, 1);
  const out = await chain.consumeTicket(ids[0], newSecret());
  assert.equal(out.success, false);
  assert.match(out.reason, /Wrong ticket secret/);
  assert.equal(chain.tickets.get(ids[0]).state, "OPEN");
});

test("unknown ticket (never reserved, or reservation not finalized yet) -> 401", async () => {
  const { gw, upstream } = setup();
  const out = await gw.handleData({ listing: METERED, headers: hdr(999, newSecret()) });
  assert.equal(out.status, 401);
  assert.match(out.headers["X-Gen402-Reason"], /unknown ticket/);
  assert.equal(upstream.fetched, 0);
});

// -------------------------------------------------------------- concurrency
test("FOCUSED concurrent: 6 simultaneous requests over 3 reserved calls -> exactly 3 served", async () => {
  const chain = fakeChain();
  const { buyer, secrets, ids } = meteredBuyer(chain, 3, 3);
  const { gw } = setup(chain);
  const reqs = [0, 1, 2, 0, 1, 2].map((i) => gw.handleData({ listing: METERED, headers: hdr(ids[i], secrets[i]) }));
  const outs = await Promise.all(reqs);
  assert.equal(outs.filter(released).length, 3);
  assert.equal(outs.filter((o) => o.status === 401).length, 3);
  assert.equal(chain.consumed.length, 3);
  assert.equal(chain.left.get(`${buyer}:2`), 0);
  assert.throws(() => chain.reserve(buyer, 2, [newSecret()]), /Not enough calls left/); // nothing more to reserve
  assert.equal(gw._activeLocks(), 0);
});

test("FOCUSED concurrent: 5 simultaneous presentations of ONE ticket -> one served, one consumption sent", async () => {
  const chain = fakeChain();
  const { secrets, ids } = meteredBuyer(chain, 5, 1);
  const { gw } = setup(chain);
  const outs = await Promise.all([1, 2, 3, 4, 5].map(() => gw.handleData({ listing: METERED, headers: hdr(ids[0], secrets[0]) })));
  assert.equal(outs.filter(released).length, 1);
  assert.equal(outs.filter((o) => o.status === 401).length, 4);
  assert.equal(chain.attempts.length, 1); // the losers were judged on the state the winner left
});

test("concurrent: different tickets are not serialized against each other", async () => {
  const chain = fakeChain({ delayMs: 40 });
  const { secrets, ids } = meteredBuyer(chain, 2, 2);
  const { gw } = setup(chain);
  const outs = await Promise.all([0, 1].map((i) => gw.handleData({ listing: METERED, headers: hdr(ids[i], secrets[i]) })));
  assert.equal(outs.filter(released).length, 2);
  assert.equal(chain.maxInFlight(), 2);
});

test("a buyer cannot reserve more calls than were paid for (on-chain deduction)", () => {
  const chain = fakeChain();
  const buyer = newBuyer();
  chain.left.set(`${buyer}:2`, 2);
  assert.throws(() => chain.reserve(buyer, 2, [newSecret(), newSecret(), newSecret()]), /Not enough calls left/);
  chain.reserve(buyer, 2, [newSecret(), newSecret()]);
  assert.throws(() => chain.reserve(buyer, 2, [newSecret()]), /Not enough calls left/);
});

// ----------------------------------------------------- failed consumption
test("missing gateway key: every ticket request is refused, no data, nothing consumed", async () => {
  const buyer = newBuyer();
  const chain = fakeChain({ hasKey: false, unlimited: [`${buyer}:1`], credits: { [`${buyer}:2`]: 3 } });
  const s = [newSecret(), newSecret()];
  const [p] = chain.reserve(buyer, 1, [s[0]]);
  const [m] = chain.reserve(buyer, 2, [s[1]]);
  const { gw, upstream } = setup(chain);
  for (const [listing, id, secret] of [[PAYWALL, p, s[0]], [METERED, m, s[1]]]) {
    const out = await gw.handleData({ listing, headers: hdr(id, secret) });
    assert.equal(out.status, 503);
    assert.match(out.headers["X-Gen402-Reason"], /no key/);
    assert.ok(!released(out));
  }
  assert.equal(chain.attempts.length, 0);
  assert.equal(upstream.fetched, 0);
});

for (const [mode, label] of [
  ["throw", "consumption call throws"],
  ["reverted", "consumption finalized with an error result"],
  ["not-finalized", "consumption never finalizes"],
  ["accepted-only", "consumption accepted but not finalized"],
]) {
  test(`failed consumption (${label}) -> 502, no data`, async () => {
    const chain = fakeChain({ consume: mode });
    const { secrets, ids } = meteredBuyer(chain, 3, 1);
    const { gw } = setup(chain);
    const out = await gw.handleData({ listing: METERED, headers: hdr(ids[0], secrets[0]) });
    assert.equal(out.status, 502);
    assert.match(out.headers["X-Gen402-Reason"], /no data released/);
    assert.ok(!released(out));
    assert.ok(!JSON.stringify(out.body).includes("paid data"));
  });
}

test("a failed consumption does not block a later retry of the same ticket", async () => {
  const chain = fakeChain();
  const { secrets, ids } = meteredBuyer(chain, 2, 1);
  let first = true;
  const real = chain.consumeTicket;
  chain.consumeTicket = async (id, s) => { if (first) { first = false; throw new Error("rpc down"); } return real(id, s); };
  const { gw } = setup(chain);
  assert.equal((await gw.handleData({ listing: METERED, headers: hdr(ids[0], secrets[0]) })).status, 502);
  assert.equal((await gw.handleData({ listing: METERED, headers: hdr(ids[0], secrets[0]) })).status, 200);
});

test("dead upstream: 502 and the ticket is not consumed", async () => {
  const chain = fakeChain();
  const { secrets, ids } = meteredBuyer(chain, 1, 1);
  const { gw } = setup(chain, { upstream: { ok: false, status: 500, body: "" } });
  const out = await gw.handleData({ listing: METERED, headers: hdr(ids[0], secrets[0]) });
  assert.equal(out.status, 502);
  assert.equal(chain.attempts.length, 0);
  assert.equal(chain.tickets.get(ids[0]).state, "OPEN");
});

test("refund voids open tickets: 402, nothing fetched, nothing consumed", async () => {
  const chain = fakeChain();
  const { buyer, secrets, ids } = meteredBuyer(chain, 4, 2);
  chain.refund(buyer, 2);
  const { gw, upstream } = setup(chain);
  const out = await gw.handleData({ listing: METERED, headers: hdr(ids[0], secrets[0]) });
  assert.equal(out.status, 402);
  assert.match(out.headers["X-Gen402-Reason"], /voided by a refund/);
  assert.equal(upstream.fetched, 0);
  assert.equal(chain.attempts.length, 0);
});

test("demo mode (no contract): 402 with the price, and ticket requests release nothing", async () => {
  const { gw, upstream } = setup({}, { deps: { demoMode: true } });
  assert.equal((await gw.handleData({ listing: METERED, headers: {} })).status, 402);
  const out = await gw.handleData({ listing: METERED, headers: hdr(1, newSecret()) });
  assert.equal(out.status, 503);
  assert.ok(!released(out));
  assert.equal(upstream.fetched, 0);
});

// --------------------------------------------------------------------- misc
test("upstream URL guard: only public http(s) sources are fetched", () => {
  for (const ok of ["https://api.open-meteo.com/v1/forecast?x=1", "http://example.com/a"]) assert.equal(isPublicHttpUrl(ok), true, ok);
  for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "http://localhost:8787/", "http://127.0.0.1/", "http://169.254.169.254/latest", "http://10.0.0.5/", "http://192.168.1.1/", "http://[::1]/", "http://user:pw@example.com/", "nonsense"]) {
    assert.equal(isPublicHttpUrl(bad), false, bad);
  }
});

test("failure reasons with newlines or non-ASCII text are safe to send as an HTTP header", async () => {
  const chain = fakeChain();
  const { secrets, ids } = meteredBuyer(chain, 1, 1);
  chain.consumeTicket = async () => { throw new Error("An unknown RPC error occurred.\n\nDetails: Rate limit exceeded — 30/min\r\nVersion: x"); };
  const { gw } = setup(chain);
  const out = await gw.handleData({ listing: METERED, headers: hdr(ids[0], secrets[0]) });
  assert.equal(out.status, 502);
  assert.match(out.headers["X-Gen402-Reason"], /^[\x20-\x7e]+$/);
  assert.ok(!released(out));
  assert.equal(headerSafe("a\r\nSet-Cookie: x=1"), "a Set-Cookie: x=1");
});

test("the 402 body never contains a secret and names the contract", () => {
  const body = x402Body({ listing: METERED, contract: CONTRACT, chainId: 61999, gatewayId: "https://gateway.test" });
  assert.equal(body.accepts[0].extra.contract, CONTRACT);
  assert.equal(body.accepts[0].network, "eip155:61999");
});

// ------------------------------------------- milestone 2: per-listing gateway
const GW_A = "0x" + "a1".repeat(20);
const GW_B = "0x" + "b2".repeat(20);
const MINE = { ...METERED, gateway: "a1".repeat(20), gateway_url: "https://a.gateway.test", dispute_window: 7200 };
const THEIRS = { ...METERED, gateway: "b2".repeat(20), gateway_url: "https://b.gateway.test", dispute_window: 86400 };

test("a listing that names this gateway is served as before", async () => {
  const chain = fakeChain();
  const { secrets, ids } = meteredBuyer(chain, 1, 1);
  const { gw } = setup(chain, { deps: { gatewayAddress: async () => GW_A.toUpperCase().replace("0X", "0x") } });
  assert.equal(await gw.servesListing(MINE), true);
  const out = await gw.handleData({ listing: MINE, headers: hdr(ids[0], secrets[0]) });
  assert.equal(out.status, 200);
  assert.ok(released(out));
  assert.deepEqual(chain.consumed, [ids[0]]);
});

test("a listing that names ANOTHER gateway -> 421, no chain read, no fetch, nothing consumed", async () => {
  const chain = fakeChain();
  const { secrets, ids } = meteredBuyer(chain, 1, 1);
  let reads = 0;
  const real = chain.getTicket; chain.getTicket = async (id) => { reads += 1; return real(id); };
  const { gw, upstream } = setup(chain, { deps: { gatewayAddress: () => GW_A } });
  assert.equal(await gw.servesListing(THEIRS), false);
  for (const headers of [hdr(ids[0], secrets[0]), {}, { "x-payment": "0x" + "ab".repeat(32) }]) {
    const out = await gw.handleData({ listing: THEIRS, headers });
    assert.equal(out.status, 421);
    assert.ok(!released(out));
    assert.match(out.headers["X-Gen402-Reason"], /served by gateway 0xb2b2/);
    assert.deepEqual(out.body.listingGateway, { account: GW_B, url: "https://b.gateway.test" });
    assert.equal(out.body.thisGateway, GW_A);
    assert.ok(!JSON.stringify(out).includes(secrets[0].slice(2)), "the secret is never echoed");
  }
  assert.equal(reads, 0);
  assert.equal(upstream.fetched, 0);
  assert.deepEqual(chain.attempts, []);
  assert.equal(chain.tickets.get(ids[0]).state, "OPEN");
});

test("a listing with no gateway on-chain, or an unreadable own account -> 502, nothing consumed", async () => {
  const chain = fakeChain();
  const { secrets, ids } = meteredBuyer(chain, 1, 1);
  const a = setup(chain, { deps: { gatewayAddress: () => GW_A } });
  for (const listing of [METERED, { ...METERED, gateway: "nope" }, { ...METERED, gateway: null }]) {
    const out = await a.gw.handleData({ listing, headers: hdr(ids[0], secrets[0]) });
    assert.equal(out.status, 502);
    assert.match(out.headers["X-Gen402-Reason"], /names no gateway account/);
  }
  const b = setup(chain, { deps: { gatewayAddress: async () => { throw new Error("rpc down\r\nX-Evil: 1"); } } });
  const out = await b.gw.handleData({ listing: MINE, headers: hdr(ids[0], secrets[0]) });
  assert.equal(out.status, 502);
  assert.match(out.headers["X-Gen402-Reason"], /^[\x20-\x7e]+$/);
  assert.deepEqual(chain.attempts, []);
});

test("a gateway without a key still answers 402 for any listing and refuses tickets with 503", async () => {
  const chain = fakeChain({ hasKey: false });
  const { secrets, ids } = meteredBuyer(chain, 1, 1);
  const { gw } = setup(chain); // default gatewayAddress: () => null
  assert.equal((await gw.handleData({ listing: THEIRS, headers: {} })).status, 402);
  const out = await gw.handleData({ listing: THEIRS, headers: hdr(ids[0], secrets[0]) });
  assert.equal(out.status, 503);
  assert.deepEqual(chain.attempts, []);
});

test("the contract's own refusal of a wrong gateway is reported as a rejection, no data", async () => {
  const chain = fakeChain();
  const { secrets, ids } = meteredBuyer(chain, 1, 1);
  chain.consumeTicket = async () => ({ finalized: false, success: false, rejected: true, reason: "consume_ticket simulation failed (Only the gateway of this listing can consume its tickets)" });
  const { gw } = setup(chain, { deps: { gatewayAddress: () => GW_A } });
  const out = await gw.handleData({ listing: MINE, headers: hdr(ids[0], secrets[0]) });
  assert.equal(out.status, 401);
  assert.match(out.headers["X-Gen402-Reason"], /Only the gateway of this listing/);
  assert.ok(!released(out));
});

test("the 402 body names the listing's own gateway account, URL and dispute window", () => {
  const body = x402Body({ listing: THEIRS, contract: CONTRACT, chainId: 61999, gatewayId: "https://fallback.test" });
  const extra = body.accepts[0].extra;
  assert.equal(extra.gateway, "https://b.gateway.test");
  assert.equal(extra.gatewayAccount, GW_B);
  assert.equal(extra.disputeWindowSeconds, 86400);
  const old = x402Body({ listing: { ...METERED, gateway_url: "javascript:alert(1)" }, contract: CONTRACT, chainId: 61999, gatewayId: "https://fallback.test" }).accepts[0].extra;
  assert.equal(old.gateway, "https://fallback.test");
  assert.equal(old.gatewayAccount, null);
  assert.equal(old.disputeWindowSeconds, null);
});

test("addressKey and publicGatewayUrl accept only what they should", () => {
  assert.equal(addressKey("0x" + "AB".repeat(20)), "ab".repeat(20));
  assert.equal(addressKey("ab".repeat(20)), "ab".repeat(20));
  for (const bad of [null, undefined, 5, "", "0x1234", "zz".repeat(20), "ab".repeat(21)]) assert.equal(addressKey(bad), null);
  assert.equal(publicGatewayUrl("https://gw.example.org"), "https://gw.example.org");
  for (const bad of [null, "", "javascript:alert(1)", "ftp://x", "not a url"]) assert.equal(publicGatewayUrl(bad), null);
});
