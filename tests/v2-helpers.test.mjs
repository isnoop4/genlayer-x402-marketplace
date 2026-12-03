// Offline unit tests for the Milestone 2 deploy / live-check helpers.
import test from "node:test";
import assert from "node:assert/strict";
import {
  A, ConfigError, GEN, PendingError, RateLimitError, UnknownOutcomeError, ZERO_ADDRESS,
  buildRecorded, createRateGuard, depositProof, formatGen, guardedFetch, isAddressArg, looksRateLimited,
  memoryStore, openJournal, payoutProof, pickFees, refusedOnChain, sameAddress, sendOnce, succeeded, toRecordedSnapshot,
} from "../deploy/v2-helpers.mjs";
import { readSettings, runDeploy, TEST_LABEL } from "../deploy/deploy.mjs";
import { stateFromLegacy } from "../docs/chain.js";

const ADDR = (c) => "0x" + c.repeat(40);
const HASH = (c) => "0x" + c.repeat(64);
const done = (hash) => ({ tx: hash, status: "FINALIZED", consensus: "MAJORITY_AGREE", execution: "FINISHED_WITH_RETURN" });

// ------------------------------------------------------------------ guard
function fakeClock() {
  let t = 1_000_000;
  const sleeps = [];
  return { now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; }, sleeps, advance: (ms) => { t += ms; } };
}

test("rate guard: spaces requests and never lets more than the cap into one minute", async () => {
  const clock = fakeClock();
  const guard = createRateGuard({ minIntervalMs: 1000, maxPerMinute: 5, now: clock.now, sleep: clock.sleep });
  const stamps = [];
  for (let i = 0; i < 12; i++) { await guard.before(); stamps.push(clock.now()); }
  for (let i = 1; i < stamps.length; i++) assert.ok(stamps[i] - stamps[i - 1] >= 1000);
  for (let i = 5; i < stamps.length; i++) assert.ok(stamps[i] - stamps[i - 5] >= 60000, "a sixth request inside one minute");
  assert.equal(guard.total, 12);
});

test("rate guard: concurrent callers are serialised", async () => {
  const clock = fakeClock();
  const guard = createRateGuard({ minIntervalMs: 500, maxPerMinute: 100, now: clock.now, sleep: clock.sleep });
  const stamps = [];
  await Promise.all([1, 2, 3, 4].map(() => guard.before().then(() => stamps.push(clock.now()))));
  assert.deepEqual(stamps.map((s) => s - stamps[0]), [0, 500, 1000, 1500]);
});

test("rate guard: a rate-limit answer trips it for good", async () => {
  const guard = createRateGuard({ minIntervalMs: 0, maxPerMinute: 100 });
  await guard.before();
  assert.throws(() => guard.inspect(429, ""), RateLimitError);
  await assert.rejects(guard.before(), RateLimitError);
  await assert.rejects(guard.before(), /nothing is retried/);
  assert.equal(guard.total, 1, "no request is counted after the trip");
  assert.equal(new RateLimitError("x").exitCode, 3);
});

test("looksRateLimited", () => {
  assert.equal(looksRateLimited(429, ""), true);
  assert.equal(looksRateLimited(200, '{"code":-32029,"message":"Rate limit exceeded"}'), true);
  assert.equal(looksRateLimited(200, ""), false);
  assert.equal(looksRateLimited(500, "internal error"), false);
});

test("guarded fetch: only the RPC URL is guarded; an error answer trips, a result does not", async () => {
  const guard = createRateGuard({ minIntervalMs: 0, maxPerMinute: 1000 });
  const answers = [];
  const calls = [];
  const base = async (url) => { calls.push(String(url)); const a = answers.shift(); return new Response(a.body, { status: a.status }); };
  const f = guardedFetch(base, "https://rpc.example/api", guard);

  answers.push({ status: 200, body: "other" });
  assert.equal(await (await f("https://elsewhere.example/x")).text(), "other");
  assert.equal(guard.total, 0);

  // A successful result that merely contains the words must not stop the run.
  answers.push({ status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: "this listing has a rate limit of 5 calls" }) });
  const ok = await f("https://rpc.example/api", { method: "POST" });
  assert.equal((await ok.json()).result, "this listing has a rate limit of 5 calls");
  assert.equal(guard.tripped, null);

  answers.push({ status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32029, message: "Rate limit exceeded" } }) });
  await assert.rejects(f("https://rpc.example/api", { method: "POST" }), RateLimitError);
  const before = calls.length;
  await assert.rejects(f("https://rpc.example/api", { method: "POST" }), RateLimitError);
  assert.equal(calls.length, before, "after the trip nothing reaches the network");
});

test("guarded fetch: HTTP 429 trips", async () => {
  const guard = createRateGuard({ minIntervalMs: 0, maxPerMinute: 1000 });
  const f = guardedFetch(async () => new Response("slow down", { status: 429 }), "https://rpc.example/api/", guard);
  await assert.rejects(f("https://rpc.example/api"), RateLimitError);
  assert.match(guard.tripped, /HTTP 429/);
});

// ---------------------------------------------------------------- journal
function scriptedChain({ nonce = 0 } = {}) {
  const chain = {
    sent: [], waited: [], nonceValue: nonce,
    nonce: async () => chain.nonceValue,
    send: async (request) => { chain.nonceValue += 1; const hash = HASH(String(chain.sent.length + 1)); chain.sent.push({ ...request, hash }); return { hash, feeSource: "simulated" }; },
    wait: async (hash) => { chain.waited.push(hash); return done(hash); },
  };
  return chain;
}
const request = { from: ADDR("a"), fn: "withdraw", args: [] };

test("sendOnce: sends once, records the hash, and a second call does not send again", async () => {
  const store = memoryStore();
  const chain = scriptedChain();
  const journal = openJournal(store, { run: 1 });
  const info = await sendOnce(journal, chain, "step", request);
  assert.equal(info.tx, HASH("1"));
  assert.equal(info.feeSource, "simulated");
  assert.equal(journal.step("step").state, "done");
  const again = await sendOnce(openJournal(store, { run: 1 }), chain, "step", request);
  assert.equal(again.tx, HASH("1"));
  assert.equal(chain.sent.length, 1);
  assert.equal(chain.waited.length, 1);
});

test("sendOnce: a transaction sent before an interruption is confirmed, not re-sent", async () => {
  const store = memoryStore();
  const chain = scriptedChain();
  chain.wait = async () => { throw new PendingError("still pending"); };
  await assert.rejects(sendOnce(openJournal(store, {}), chain, "step", request), PendingError);
  assert.equal(JSON.parse(store.text).steps.step.state, "sent");
  assert.equal(JSON.parse(store.text).steps.step.hash, HASH("1"));

  chain.wait = async (hash) => { chain.waited.push(hash); return done(hash); };
  const info = await sendOnce(openJournal(store, {}), chain, "step", request);
  assert.equal(info.tx, HASH("1"));
  assert.equal(chain.sent.length, 1, "the transaction was sent exactly once");
  assert.deepEqual(chain.waited, [HASH("1")]);
});

test("sendOnce: interrupted before the hash was saved — safe to send only if the sender's count did not move", async () => {
  // Case 1: the send never left (count unchanged) -> send now.
  let store = memoryStore();
  let chain = scriptedChain({ nonce: 7 });
  chain.send = async () => { throw new Error("network down before submit"); };
  await assert.rejects(sendOnce(openJournal(store, {}), chain, "step", request), /network down/);
  assert.equal(JSON.parse(store.text).steps.step.state, "sending");
  const healthy = scriptedChain({ nonce: 7 });
  const info = await sendOnce(openJournal(store, {}), healthy, "step", request);
  assert.equal(healthy.sent.length, 1);
  assert.equal(info.status, "FINALIZED");

  // Case 2: the count moved -> unknown outcome, nothing is sent.
  store = memoryStore();
  chain = scriptedChain({ nonce: 7 });
  chain.send = async () => { chain.nonceValue += 1; throw new Error("connection dropped after submit"); };
  await assert.rejects(sendOnce(openJournal(store, {}), chain, "step", request), /connection dropped/);
  const later = scriptedChain({ nonce: 8 });
  await assert.rejects(sendOnce(openJournal(store, {}), later, "step", request), UnknownOutcomeError);
  assert.equal(later.sent.length, 0);
  assert.equal(new UnknownOutcomeError("x").exitCode, 5);
});

test("journal: remembers values, refuses a state file from another run, stores bigint as text", async () => {
  const store = memoryStore();
  const journal = openJournal(store, { contract: "0xabc" });
  assert.equal(journal.resumed, false);
  let calls = 0;
  const first = await journal.memo("balance", async () => { calls += 1; return { wei: 5n * GEN }; });
  const second = await openJournal(store, { contract: "0xabc" }).memo("balance", async () => { calls += 1; return { wei: 0n }; });
  assert.equal(calls, 1);
  assert.deepEqual(first, { wei: "5000000000000000000" });
  assert.deepEqual(second, first);
  assert.equal(openJournal(store, { contract: "0xabc" }).resumed, true);
  assert.throws(() => openJournal(store, { contract: "0xdef" }), ConfigError);
});

// ----------------------------------------------------------------- proofs
test("payoutProof: recipient who did not send the transaction must receive exactly the amount", () => {
  const p = payoutProof({ payee: ADDR("b"), amount: 3n * GEN / 10n, payeeIsSender: false,
    before: { payee: 10n * GEN, contract: 2n * GEN }, after: { payee: 10n * GEN + 3n * GEN / 10n, contract: 2n * GEN - 3n * GEN / 10n } });
  assert.equal(p.arrived, true);
  assert.equal(p.payeeChange, "300000000000000000");
  assert.equal(p.contractChange, "-300000000000000000");
  const short = payoutProof({ payee: ADDR("b"), amount: 3n, payeeIsSender: false, before: { payee: 0n, contract: 3n }, after: { payee: 2n, contract: 0n } });
  assert.equal(short.arrived, false);
});

test("payoutProof: a recipient who sent the transaction pays its own fee, within the slack", () => {
  const amount = GEN / 2n;
  const fee = 126_304_000_000_823n;
  const good = payoutProof({ payee: ADDR("b"), amount, payeeIsSender: true, before: { payee: GEN, contract: GEN }, after: { payee: GEN + amount - fee, contract: GEN - amount } });
  assert.equal(good.arrived, true);
  const notPaid = payoutProof({ payee: ADDR("b"), amount, payeeIsSender: true, before: { payee: GEN, contract: GEN }, after: { payee: GEN - fee, contract: GEN } });
  assert.equal(notPaid.arrived, false, "books-only payout: nothing left the contract");
  const contractKept = payoutProof({ payee: ADDR("b"), amount, payeeIsSender: true, before: { payee: GEN, contract: GEN }, after: { payee: GEN + amount - fee, contract: GEN } });
  assert.equal(contractKept.arrived, false);
  const zero = payoutProof({ payee: ADDR("b"), amount: 0n, payeeIsSender: true, before: { payee: GEN, contract: GEN }, after: { payee: GEN, contract: GEN } });
  assert.equal(zero.arrived, false, "a zero payout proves nothing");
  // Works on the strings a resumed run reads back from the journal.
  const fromText = payoutProof({ payee: ADDR("b"), amount: "5", payeeIsSender: false, before: { payee: "1", contract: "9" }, after: { payee: "6", contract: "4" } });
  assert.equal(fromText.arrived, true);
});

test("depositProof, formatGen, pickFees, small predicates", () => {
  assert.equal(depositProof({ amount: GEN, before: "0", after: GEN.toString() }).arrived, true);
  assert.equal(depositProof({ amount: GEN, before: 0n, after: GEN - 1n }).arrived, false);
  assert.equal(formatGen(GEN / 10n), "0.1");
  assert.equal(formatGen(-3n * GEN), "-3");
  assert.deepEqual(pickFees({ distribution: { a: 1 }, feeValue: 5n, other: true }), { distribution: { a: 1 }, feeValue: 5n });
  assert.deepEqual(pickFees({ distribution: 1, feeValue: 2n, messageAllocations: [1] }), { distribution: 1, feeValue: 2n, messageAllocations: [1] });
  assert.throws(() => pickFees({}));
  assert.equal(isAddressArg(A("ab".repeat(20))), true);
  assert.equal(A("ab".repeat(20)).$address, "0x" + "ab".repeat(20));
  assert.equal(sameAddress("0xABcd", "abcd"), true);
  assert.equal(sameAddress("", ""), false);
  assert.equal(succeeded(done(HASH("1"))), true);
  assert.equal(refusedOnChain({ status: "FINALIZED", execution: "FINISHED_WITH_ERROR" }), true);
  assert.equal(refusedOnChain({ status: "PENDING", execution: undefined }), false, "not final is not a refusal");
});

// ------------------------------------------------------- snapshot / recorded
const market = {
  config: { version: "milestone-2", deployer: "f".repeat(40), listings: 2, purchases: 1, tickets: 1, now: 100 },
  listings: [
    { id: 2, seller: "f".repeat(40), title: "Jakarta Weather Now", description: "d".repeat(20), data_url: "https://a.example/w", model: 1, price_wei: "100000000000000000", gateway: "f".repeat(40), gateway_url: "", dispute_window: 86400, gateway_changed_at: 0, created_at: 2, verdict: null },
    { id: 1, seller: "f".repeat(40), title: "BTC Price Snapshot", description: "d".repeat(20), data_url: "https://a.example/b", model: 0, price_wei: "1000000000000000000", gateway: "f".repeat(40), gateway_url: "", dispute_window: 3600, gateway_changed_at: 0, created_at: 1, verdict: { verdict: "MATCH", confidence: 90, reason: "ok", checked_by: "a".repeat(40), at: 50 } },
  ],
  contract_balance: "1000000000000000000",
  sellers: [{ seller: "f".repeat(40), escrow: { held: "1000000000000000000", available: "0", withdrawable_now: "0", inside_window: "1000000000000000000", frozen_by_verdict: "0", open_purchases: 1, next_release_at: 3700, now: 100 } }],
};
const activity = {
  purchases: [{ id: 1, buyer: "b".repeat(40), listing_id: 1, seller: "f".repeat(40), amount: "1000000000000000000", units: 1, used: 0, at: 60, state: "HELD", refunded: "0", window: 3600, release_due: 3660 }],
  tickets: [{ id: 1, buyer: "b".repeat(40), listing_id: 1, state: "OPEN", usable: true }],
  now: 100,
};

test("toRecordedSnapshot: two batch reads become the snapshot the page falls back to", () => {
  const snap = toRecordedSnapshot(market, activity, "2026-12-08T02:00:00.000Z");
  assert.equal(snap.readAt, "2026-12-08T02:00:00.000Z");
  assert.equal(snap.listings.length, 2);
  assert.equal("verdict" in snap.listings[0], false);
  assert.equal(snap.verdicts["1"].verdict, "MATCH");
  assert.equal(snap.verdicts["2"], null);
  assert.equal(snap.escrow[0].escrow.held, "1000000000000000000");
  // The page's own reader accepts it as a milestone-2 state.
  const state = stateFromLegacy(snap, null);
  assert.equal(state.perListing, true);
  assert.equal(state.version, "milestone-2");
  assert.equal(state.listings.length, 2);
  assert.equal(state.balance, "1000000000000000000");
  assert.equal(state.purchases.length, 1);
  assert.equal(state.tickets.length, 1);
  assert.equal(state.sellers.length, 1);
  assert.deepEqual(state.recordedSections, []);
  assert.throws(() => toRecordedSnapshot({}, activity, "x"));
  assert.deepEqual(toRecordedSnapshot(market, null, "x").purchases, []);
});

const deployment = {
  network: "studionet", chainId: 61999, version: "milestone-2", instance: "production", deployer: ADDR("f"),
  seedGateway: ADDR("f"), seedDisputeWindowSeconds: 86400, deployTx: HASH("a"), contractAddress: ADDR("1"),
  deployStatus: done(HASH("a")), seedTxs: { 1: done(HASH("b")), 2: done(HASH("c")) },
  listings: [{ id: 1, title: "BTC Price Snapshot", price_wei: "1000000000000000000" }, { id: 2, title: "Jakarta Weather Now", price_wei: 100000000000000000 }],
  deployedAt: "2026-12-08T01:00:00.000Z",
};
const testDeployment = { version: "milestone-2", instance: "test", contractAddress: ADDR("2"), deployTx: HASH("d"), deployStatus: done(HASH("d")) };
const live = {
  version: "milestone-2", contract: ADDR("1"), testContract: ADDR("2"), coreOn: "test", startedAt: "s", finishedAt: "f",
  transactions: {
    "verify_delivery: listing #2": { ...done(HASH("e")), instance: "production" },
    "Test instance · withdraw — must be refused": { tx: HASH("9"), status: "FINALIZED", execution: "FINISHED_WITH_ERROR", refused: true, instance: "test" },
  },
  checks: [
    { name: "verify_delivery on listing #2", expect: "MATCH", pass: true, instance: "production", verdict: { verdict: "MATCH" } },
    { name: "Test instance · seller cannot withdraw", expect: "refused", pass: false, instance: "test" },
  ],
};

test("buildRecorded: timeline, checks and snapshot for the page", () => {
  const snapshot = toRecordedSnapshot(market, activity, "t");
  const r = buildRecorded({ deployment, live, snapshot, testDeployment });
  assert.equal(r.contract, ADDR("1"));
  assert.equal(r.version, "milestone-2");
  assert.equal(r.testInstance, ADDR("2"));
  assert.equal(r.liveCheckStartedAt, "s");
  assert.deepEqual(r.activity.map((a) => a.tx), [HASH("a"), HASH("b"), HASH("c"), HASH("d"), HASH("e"), HASH("9")]);
  assert.equal(r.activity[0].label, "Deploy the milestone-2 contract");
  assert.equal(r.activity[1].label, "create_listing #1 — BTC Price Snapshot");
  assert.equal(r.activity[5].refused, true);
  assert.equal(r.activity[5].instance, "test");
  assert.deepEqual(r.checks.map((c) => c.pass), [true, false]);
  assert.equal("verdict" in r.checks[0], false, "only name / expect / pass go to the page");
  assert.equal(r.listings[1].price_wei, "100000000000000000");
  assert.equal(r.snapshot, snapshot);
  assert.doesNotMatch(JSON.stringify(r), /key|secret/i);
});

test("buildRecorded: a live check of another contract, an unfinished one or a milestone-1 one is left out", () => {
  for (const other of [{ ...live, contract: ADDR("9") }, { ...live, finishedAt: null }, { ...live, version: undefined }, null]) {
    const r = buildRecorded({ deployment, live: other, testDeployment });
    assert.deepEqual(r.checks, []);
    assert.equal(r.liveCheckStartedAt, null);
    assert.equal(r.testInstance, null);
    assert.deepEqual(r.activity.map((a) => a.tx), [HASH("a"), HASH("b"), HASH("c")]);
    assert.equal("snapshot" in r, false);
  }
  assert.throws(() => buildRecorded({ deployment: { ...deployment, version: "milestone-1" } }), /milestone-2/);
  assert.throws(() => buildRecorded({ deployment: {} }));
  assert.throws(() => buildRecorded({ deployment, snapshot: { config: { version: "milestone-1" } } }));
});

// ----------------------------------------------------------------- deploy
const KEY = "0x" + "7".repeat(64); // not a real key; distinct from every fake hash above
const derive = () => ADDR("f");

test("deploy settings: the derived deployer must equal EXPECTED_DEPLOYER before anything else happens", () => {
  const base = { PRIVATE_KEY: KEY, EXPECTED_DEPLOYER: ADDR("f"), GATEWAY_ADDRESS: "seller" };
  const s = readSettings(base, derive);
  assert.equal(s.instance, "production");
  assert.equal(s.gateway, ZERO_ADDRESS);
  assert.equal(s.gatewayIsSeller, true);
  assert.equal(s.window, 86400);
  assert.equal(readSettings({ ...base, EXPECTED_DEPLOYER: ADDR("F") }, derive).deployer, ADDR("f"), "case-insensitive");
  assert.throws(() => readSettings({ ...base, EXPECTED_DEPLOYER: ADDR("e") }, derive), /Nothing was sent/);
  assert.throws(() => readSettings({ ...base, EXPECTED_DEPLOYER: "" }, derive), /EXPECTED_DEPLOYER env is required/);
  assert.throws(() => readSettings({ ...base, PRIVATE_KEY: "0x12" }, derive), ConfigError);
  assert.throws(() => readSettings({ ...base, GATEWAY_ADDRESS: "" }, derive), /GATEWAY_ADDRESS/);
  assert.throws(() => readSettings({ ...base, DISPUTE_WINDOW_SECONDS: "60" }, derive), /3600/);
  assert.throws(() => readSettings({ ...base, GATEWAY_URL: "ftp://x" }, derive), /GATEWAY_URL/);
  assert.throws(() => readSettings({ ...base, INSTANCE: "staging" }, derive), /INSTANCE/);
  const other = readSettings({ ...base, GATEWAY_ADDRESS: ADDR("9"), GATEWAY_URL: "https://gw.example", DISPUTE_WINDOW_SECONDS: "7200" }, derive);
  assert.equal(other.gatewayIsSeller, false);
  assert.equal(other.window, 7200);
  // The error never contains the key.
  try { readSettings({ ...base, EXPECTED_DEPLOYER: ADDR("e") }, derive); } catch (e) { assert.equal(e.message.includes(KEY), false); }
  const t = readSettings({ PRIVATE_KEY: KEY, EXPECTED_DEPLOYER: ADDR("f"), INSTANCE: "test" }, derive);
  assert.equal(t.instance, "test");
  assert.equal("gateway" in t, false);
});

function deployChain() {
  const state = { deploys: 0, creates: [], nonce: 0, reads: [] };
  const listings = [];
  const api = (contract) => ({
    rpcUrl: "offline", explorer: "https://explorer.example", contract, state,
    nonce: async () => state.nonce,
    deploy: async () => { state.deploys += 1; state.nonce += 1; return { hash: HASH("a"), feeSource: "default" }; },
    send: async (req) => {
      state.nonce += 1; state.creates.push(req);
      listings.push({ id: listings.length + 1, seller: "f".repeat(40), title: req.args[0], price_wei: String(req.args[4]), gateway: req.args[5].$address.slice(2), dispute_window: req.args[7], verdict: null });
      return { hash: HASH(String(listings.length)) };
    },
    wait: async (hash) => ({ ...done(hash), ...(hash === HASH("a") ? { to_address: ADDR("c") } : {}) }),
    readJson: async (fn) => {
      state.reads.push(fn);
      if (fn === "get_config") return { version: "milestone-2", deployer: "f".repeat(40) };
      return { config: {}, listings: [...listings].reverse() };
    },
    at: (address) => api(address),
  });
  return api(null);
}
const seed = [
  { id: 1, title: "BTC Price Snapshot", description: "d".repeat(20), data_url: "https://a.example/b", model: 0, price_wei: "1000000000000000000" },
  { id: 2, title: "Jakarta Weather Now", description: "d".repeat(20), data_url: "https://a.example/w", model: 1, price_wei: "100000000000000000" },
];

test("runDeploy: production deploys once, takes the address from to_address, seeds, and a re-run sends nothing", async () => {
  const settings = readSettings({ PRIVATE_KEY: KEY, EXPECTED_DEPLOYER: ADDR("f"), GATEWAY_ADDRESS: "seller" }, derive);
  const chain = deployChain();
  const store = memoryStore();
  const saved = [];
  const out = await runDeploy({ chain, settings, journal: openJournal(store, {}), code: "code", listings: seed, save: (o) => saved.push(JSON.stringify(o)), log: () => {} });
  assert.equal(out.contractAddress, ADDR("c"));
  assert.equal(out.deployTx, HASH("a"));
  assert.equal(out.instance, "production");
  assert.equal(out.seedGateway, ADDR("f"));
  assert.equal(out.seedGatewayIsSeller, true);
  assert.deepEqual(Object.keys(out.seedTxs), ["1", "2"]);
  assert.deepEqual(out.listings.map((l) => l.id), [1, 2]);
  assert.equal(chain.state.creates[0].args[5].$address, ZERO_ADDRESS, "the gateway goes out as an Address argument");
  assert.equal(chain.state.creates[0].args[4], 10n ** 18n);
  assert.equal(chain.state.deploys, 1);
  for (const text of saved) assert.equal(text.includes(KEY), false, "the key is never written");
  assert.equal(store.text.includes(KEY), false, "the key is never in the state file");

  const again = await runDeploy({ chain, settings, journal: openJournal(store, {}), code: "code", listings: seed, log: () => {} });
  assert.equal(again.contractAddress, ADDR("c"));
  assert.equal(chain.state.deploys, 1, "no second deploy");
  assert.equal(chain.state.creates.length, 2, "no second seeding");
  assert.equal(again.deployedAt, out.deployedAt);
});

test("runDeploy: interrupted after the deploy was sent — the re-run confirms it and continues with the next listing", async () => {
  const settings = readSettings({ PRIVATE_KEY: KEY, EXPECTED_DEPLOYER: ADDR("f"), GATEWAY_ADDRESS: "seller" }, derive);
  const chain = deployChain();
  const store = memoryStore();
  const realSend = chain.at(ADDR("c")).send;
  let failOnce = true;
  const flaky = { ...chain, at: (address) => ({ ...chain.at(address), send: async (req) => { if (failOnce && req.args[0] === seed[1].title) { failOnce = false; throw new Error("link dropped"); } return realSend(req); } }) };
  await assert.rejects(runDeploy({ chain: flaky, settings, journal: openJournal(store, {}), code: "c", listings: seed, log: () => {} }), /link dropped/);
  assert.equal(chain.state.deploys, 1);
  assert.equal(chain.state.creates.length, 1);
  const out = await runDeploy({ chain: flaky, settings, journal: openJournal(store, {}), code: "c", listings: seed, log: () => {} });
  assert.equal(chain.state.deploys, 1, "the contract is not deployed twice");
  assert.equal(chain.state.creates.length, 2, "listing #1 is not created twice");
  assert.deepEqual(out.listings.map((l) => l.title), seed.map((l) => l.title));
});

test("runDeploy: the test instance is labelled and gets no listings", async () => {
  const settings = readSettings({ PRIVATE_KEY: KEY, EXPECTED_DEPLOYER: ADDR("f"), INSTANCE: "test" }, derive);
  const chain = deployChain();
  const out = await runDeploy({ chain, settings, journal: openJournal(memoryStore(), {}), code: "c", listings: seed, log: () => {} });
  assert.equal(out.instance, "test");
  assert.equal(out.label, TEST_LABEL);
  assert.equal(out.contractAddress, ADDR("c"));
  assert.equal(chain.state.creates.length, 0);
  assert.equal("seedTxs" in out, false);
  assert.deepEqual(chain.state.reads, ["get_config"]);
});

test("runDeploy: a deploy that did not succeed, or an answer without to_address, stops before any listing", async () => {
  const settings = readSettings({ PRIVATE_KEY: KEY, EXPECTED_DEPLOYER: ADDR("f"), GATEWAY_ADDRESS: "seller" }, derive);
  const noAddress = deployChain();
  noAddress.wait = async (hash) => done(hash);
  await assert.rejects(runDeploy({ chain: noAddress, settings, journal: openJournal(memoryStore(), {}), code: "c", listings: seed, log: () => {} }), /to_address/);
  const failed = deployChain();
  failed.wait = async (hash) => ({ ...done(hash), execution: "FINISHED_WITH_ERROR" });
  await assert.rejects(runDeploy({ chain: failed, settings, journal: openJournal(memoryStore(), {}), code: "c", listings: seed, log: () => {} }), /deploy .* ended/);
  assert.equal(noAddress.state.creates.length + failed.state.creates.length, 0);
});

// ------------------------------------------------------------ set-contract
import { readFileSync } from "node:fs";
import { replaceContract } from "../tools/set-contract.mjs";

test("set-contract: every place the page names its contract moves to the new address", () => {
  const html = readFileSync(new URL("../docs/index.html", import.meta.url), "utf8");
  const next = ADDR("5");
  const r = replaceContract(html, next);
  assert.match(r.previous, /^0x[0-9a-fA-F]{40}$/);
  assert.ok(r.replaced >= 5);
  assert.equal(r.html.includes(r.previous), false);
  assert.ok(r.html.includes(`data-contract="${next}"`));
  assert.ok(r.html.includes(`/address/${next}`));
  assert.equal(replaceContract(r.html, next).replaced, 0, "running it twice changes nothing");
  assert.throws(() => replaceContract("<body>", next), /data-contract/);
  assert.throws(() => replaceContract(html, "0x12"), /not a 0x address/);
});
