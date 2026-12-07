// Focused checks for the app's chain layer (docs/chain.js): input parsing,
// the shared state shape for both contract generations, the fee-aware write
// with its plain-language states, and the wallet connection. No network.
//   node --test tests/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  addressKey, chainParams, connectWallet, ensureChain, gatewayUrlInput, isAddress, newTicketSecret, parseGen, plainError,
  readAccount, readMarket, sameAddress, sendWrite, stateFromLegacy, stateFromSnapshot, wei, windowSeconds, x402Preview,
} from "../docs/chain.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONTRACT = "0x00000000000000000000000000000000000000c1";
const A = "0x" + "a1".repeat(20);
const noSleep = () => Promise.resolve();
const CHAIN = { id: 61999, name: "Genlayer Studio Network", rpcUrls: { default: { http: ["https://studio.genlayer.com/api"] } }, nativeCurrency: { name: "GEN Token", symbol: "GEN", decimals: 18 }, blockExplorers: { default: { url: "https://explorer-studio.genlayer.com" } } };

test("parseGen turns GEN text into exact wei and refuses anything else", () => {
  assert.equal(parseGen("1"), 10n ** 18n);
  assert.equal(parseGen(" 0.1 "), 10n ** 17n);
  assert.equal(parseGen("0.000000000000000001"), 1n);
  assert.equal(parseGen("123456.5"), 123456500000000000000000n);
  for (const bad of ["", "0", "0.0", "-1", "1e3", "1,5", "abc", "0.0000000000000000001", "1.", ".5", null, undefined, "1 GEN"]) assert.throws(() => parseGen(bad));
});

test("wei reads strings, numbers and bigints; garbage is zero", () => {
  assert.equal(wei("300000000000000000"), 300000000000000000n);
  assert.equal(wei(5), 5n);
  assert.equal(wei(7n), 7n);
  for (const bad of ["", "abc", "-4", null, undefined, {}, NaN, -1]) assert.equal(wei(bad), 0n);
});

test("windowSeconds enforces 1 hour to 30 days in whole hours or days", () => {
  assert.equal(windowSeconds("1", "hours"), 3600);
  assert.equal(windowSeconds("24", "hours"), 86400);
  assert.equal(windowSeconds("30", "days"), 2592000);
  for (const [n, u] of [["0", "hours"], ["31", "days"], ["721", "hours"], ["1.5", "hours"], ["x", "days"], ["2", "weeks"], ["", "hours"]]) assert.throws(() => windowSeconds(n, u));
});

test("gatewayUrlInput allows empty or plain http(s) only", () => {
  assert.equal(gatewayUrlInput(""), "");
  assert.equal(gatewayUrlInput(" https://gw.example.org "), "https://gw.example.org");
  for (const bad of ["javascript:alert(1)", "ftp://x.example", "gw.example.org", "https://x.example/<script>", "https://x.example/" + "a".repeat(200)]) assert.throws(() => gatewayUrlInput(bad));
});

test("address helpers", () => {
  assert.equal(isAddress(A), true);
  assert.equal(isAddress(A.slice(2)), false);
  assert.equal(addressKey("0x" + "AB".repeat(20)), "ab".repeat(20));
  assert.equal(addressKey("nope"), "");
  assert.equal(sameAddress(A, A.slice(2).toUpperCase()), true);
  assert.equal(sameAddress("", ""), false);
});

test("plainError gives one plain sentence and never raw markup or stack text", () => {
  assert.match(plainError({ code: 4001, message: "MetaMask Tx Signature: User denied transaction signature." }), /declined/);
  assert.match(plainError(new Error("Rate limit exceeded — 30/min")), /rate-limiting/);
  assert.match(plainError(new Error("insufficient funds for gas * price + value")), /enough GEN/);
  assert.match(plainError(new TypeError("Failed to fetch")), /could not be reached/);
  assert.equal(plainError(new Error("execution failed: UserError(message='Not enough calls left')")), "The contract refused this: Not enough calls left.");
  const odd = plainError(new Error("boom\r\n<script>alert(1)</script>\u0000" + "x".repeat(500)));
  assert.ok(odd.length < 220 && !/[\r\n\u0000]/.test(odd));
  assert.match(plainError(undefined), /unknown reason/);
});

test("newTicketSecret: 32 random bytes and their sha256, as the contract expects", async () => {
  const a = await newTicketSecret(webcrypto);
  const b = await newTicketSecret(webcrypto);
  assert.match(a.secret, /^0x[0-9a-f]{64}$/);
  assert.match(a.commitment, /^[0-9a-f]{64}$/);
  assert.notEqual(a.secret, b.secret);
  assert.equal(a.commitment, createHash("sha256").update(Buffer.from(a.secret.slice(2), "hex")).digest("hex"));
});

// ---- a fake milestone-2 contract -------------------------------------------
const V2_LISTING = { id: 1, seller: "a1".repeat(20), title: "BTC", description: "d", data_url: "https://x.example/a", model: 1, price_wei: "100000000000000000", gateway: "b2".repeat(20), gateway_url: "https://gw.example.org", dispute_window: 7200, gateway_changed_at: 0, verdict: { verdict: "MATCH", confidence: 90, reason: "ok", at: 5 } };
function fakeV2(overrides = {}) {
  const calls = [];
  const answers = {
    get_config: () => JSON.stringify({ version: "milestone-2", listings: 1, purchases: 1, tickets: 2 }),
    market_snapshot: () => JSON.stringify({ config: { version: "milestone-2", listings: 1, purchases: 1, tickets: 2 }, listings: [V2_LISTING], contract_balance: "300000000000000000", sellers: [{ seller: "a1".repeat(20), escrow: { held: "300000000000000000" } }] }),
    recent_activity: () => JSON.stringify({ purchases: [{ id: 1, amount: "300000000000000000" }], tickets: [{ id: 2 }, { id: 1 }] }),
    account_overview: () => JSON.stringify({ account: "c3".repeat(20), access: [{ listing_id: 1, model: 1, unlimited: false, calls_left: 1, open_tickets: 1, consumed: 1, paid: "300000000000000000", refunded: "0", refundable: "200000000000000000", tickets: [{ id: 1, state: "CONSUMED", usable: false, metered: true }, { id: 2, state: "OPEN", usable: true, metered: true }] }], selling: [], serving: [], escrow: { held: "0" } }),
    ...overrides,
  };
  const read = async (name, args = []) => { calls.push([name, args]); if (!answers[name]) throw new Error("unexpected read " + name); return answers[name](args); };
  return { read, calls };
}

test("milestone-2: the whole market is three reads and listings carry their own gateway and window", async () => {
  const { read, calls } = fakeV2();
  const state = await readMarket(read);
  assert.deepEqual(calls.map((c) => c[0]), ["get_config", "market_snapshot", "recent_activity"]);
  assert.equal(state.perListing, true);
  assert.equal(state.listings[0].gateway, "b2".repeat(20));
  assert.equal(state.listings[0].gateway_url, "https://gw.example.org");
  assert.equal(state.listings[0].dispute_window, 7200);
  assert.equal(state.listings[0].verdict.verdict, "MATCH");
  assert.equal(state.balance, "300000000000000000");
  assert.equal(state.tickets.length, 2);
  assert.deepEqual(state.recordedSections, []);
});

test("milestone-2: activity failing leaves the market readable; a missing snapshot is an error", async () => {
  const ok = await readMarket(fakeV2({ recent_activity: () => { throw new Error("rate limit"); } }).read);
  assert.equal(ok.listings.length, 1);
  assert.deepEqual(ok.purchases, []);
  await assert.rejects(readMarket(fakeV2({ market_snapshot: () => "" }).read), /no market snapshot/);
});

test("milestone-2: one read answers an account, with the address wrapped", async () => {
  const { read, calls } = fakeV2();
  const state = stateFromSnapshot(JSON.parse(await read("market_snapshot")), null);
  calls.length = 0;
  const acct = await readAccount(read, state, "0x" + "C3".repeat(20), (hex) => ({ wrapped: hex }));
  assert.deepEqual(calls, [["account_overview", [{ wrapped: "0x" + "c3".repeat(20) }]]]);
  assert.equal(acct.access[0].refundable, "200000000000000000");
  assert.deepEqual(acct.access[0].tickets.map((t) => [t.id, t.state, t.usable]), [[1, "CONSUMED", false], [2, "OPEN", true]]);
  await assert.rejects(readAccount(read, state, "nope"), /not an address/);
});

test("milestone-2 contract and the recorded snapshot map to the same shape, with each listing carrying its own gateway and window", async () => {
  const recorded = JSON.parse(await readFile(path.join(ROOT, "docs", "recorded.json"), "utf-8"));
  const state = stateFromLegacy(recorded.snapshot, null);
  assert.equal(state.perListing, true);
  assert.equal(state.version, "milestone-2");
  assert.equal(state.listings.length, 3);
  for (const l of state.listings) {
    assert.equal(l.gateway, recorded.snapshot.config.deployer);
    assert.equal(l.gateway, l.seller);
    assert.equal(l.dispute_window, recorded.seedDisputeWindowSeconds);
    assert.ok(l.dispute_window >= recorded.snapshot.config.min_dispute_window_seconds);
    assert.ok(l.dispute_window <= recorded.snapshot.config.max_dispute_window_seconds);
    assert.equal(l.gateway_url, "");
    assert.match(l.price_wei, /^\d+$/);
  }
  assert.equal(state.listings[0].verdict, null);
  assert.equal(state.listings[1].verdict.verdict, "MATCH");
  assert.deepEqual(state.recordedSections, []);
  // A live milestone-2 read whose escrow section failed falls back to the snapshot for that section only.
  const live = { listings: recorded.snapshot.listings, config: recorded.snapshot.config, contract_balance: "5",
    verdicts: { ok: true, data: {} }, escrow: { ok: false, data: null }, purchases: { ok: true, data: [] }, tickets: { ok: true, data: [] } };
  const mixed = stateFromLegacy(live, recorded.snapshot);
  assert.deepEqual(mixed.recordedSections, ["escrow"]);
  assert.equal(mixed.sellers.length, recorded.snapshot.escrow.length);
  assert.equal(mixed.listings[0].verdict, null);
});

test("milestone-2 account: one overview read, refundable only where something was paid", async () => {
  const recorded = JSON.parse(await readFile(path.join(ROOT, "docs", "recorded.json"), "utf-8"));
  const state = stateFromLegacy(recorded.snapshot, null);
  const calls = [];
  const read = async (name, args) => {
    calls.push([name, args]);
    if (name === "account_overview") return JSON.stringify({ account: "a1".repeat(20), access: [{ listing_id: 2, model: 1, unlimited: false, calls_left: 2, open_tickets: 1, consumed: 0, paid: "200000000000000000", refunded: "0", refundable: "200000000000000000", tickets: [{ id: 1, state: "OPEN", usable: true, metered: true }] }], selling: [], serving: [], escrow: { held: "0" } });
    throw new Error("unexpected " + name);
  };
  const acct = await readAccount(read, state, A);
  assert.deepEqual(calls, [["account_overview", ["0x" + "a1".repeat(20)]]]);
  assert.deepEqual(acct.access.map((a) => a.listing_id), [2]);
  assert.equal(acct.access[0].refundable, "200000000000000000");
  assert.equal(acct.access[0].calls_left, 2);
  assert.deepEqual(acct.access[0].tickets.map((t) => [t.id, t.state, t.usable]), [[1, "OPEN", true]]);
  assert.deepEqual(acct.selling, []);
  assert.deepEqual(acct.serving, []);
  assert.equal(acct.escrow.held, "0");
});

test("x402Preview names the listing's own gateway and window", () => {
  const state = stateFromSnapshot({ config: {}, listings: [V2_LISTING] }, null);
  const extra = x402Preview(state.listings[0], CONTRACT).accepts[0].extra;
  assert.equal(extra.gateway, "https://gw.example.org");
  assert.equal(extra.gatewayAccount, "0x" + "b2".repeat(20));
  assert.equal(extra.disputeWindowSeconds, 7200);
});

// ---- writes ----------------------------------------------------------------
function fakeClient({ estimate = "ok", write = "ok", statuses = ["PENDING", "ACCEPTED", "FINALIZED"], execution = "FINISHED_WITH_RETURN", consensus = "MAJORITY_AGREE" } = {}) {
  const log = [];
  let poll = 0;
  return {
    log,
    estimateTransactionFeesForWrite: async (a) => { log.push(["estimateWrite", a.functionName, a.value]); if (estimate === "ok") return { distribution: "d", feeValue: 7n, messageAllocations: [1] }; throw new Error(estimate); },
    estimateTransactionFees: async () => { log.push(["estimateGeneral"]); return { distribution: "g", feeValue: 9n }; },
    writeContract: async (a) => { log.push(["write", a.functionName, a.value, a.fees]); if (write === "ok") return "0x" + "ab".repeat(32); throw write; },
    getTransaction: async () => { const s = statuses[Math.min(poll, statuses.length - 1)]; poll += 1; if (s === "throw") throw new Error("rpc hiccup"); return { statusName: s, txExecutionResultName: execution, result_name: consensus }; },
  };
}
const CALL = { address: CONTRACT, functionName: "buy_access", args: [1], value: 5n };
const run = async (client) => { const states = []; const last = await sendWrite(client, CALL, (s) => states.push(s.phase), { sleep: noSleep }); return { states, last }; };

test("sendWrite: estimate for this exact call, wallet, pending, finalized", async () => {
  const client = fakeClient();
  const { states, last } = await run(client);
  assert.deepEqual([...new Set(states)], ["preparing", "wallet", "pending", "finalized"]);
  assert.equal(last.phase, "finalized");
  assert.match(last.hash, /^0x(ab){32}$/);
  assert.deepEqual(client.log[0], ["estimateWrite", "buy_access", 5n]);
  assert.deepEqual(client.log[1], ["write", "buy_access", 5n, { distribution: "d", feeValue: 7n, messageAllocations: [1] }]);
});

test("sendWrite: a call the contract would refuse is never sent", async () => {
  const client = fakeClient({ estimate: "execution failed: UserError(message='Payment must equal the price')" });
  const { states, last } = await run(client);
  assert.deepEqual(states, ["preparing", "failed"]);
  assert.equal(last.message, "The contract refused this: Payment must equal the price.");
  assert.equal(client.log.some((l) => l[0] === "write"), false);
});

test("sendWrite: a rate limit on the estimate stops; any other estimate failure falls back to the general fee estimate", async () => {
  const limited = fakeClient({ estimate: "Rate limit exceeded" });
  assert.equal((await run(limited)).last.phase, "failed");
  assert.equal(limited.log.some((l) => l[0] === "write" || l[0] === "estimateGeneral"), false);
  const fallback = fakeClient({ estimate: "method not found" });
  assert.equal((await run(fallback)).last.phase, "finalized");
  assert.deepEqual(fallback.log.find((l) => l[0] === "write")[3], { distribution: "g", feeValue: 9n });
});

test("sendWrite: declining in the wallet is a plain failure with no hash", async () => {
  const { states, last } = await run(fakeClient({ write: { code: 4001, message: "User rejected the request." } }));
  assert.deepEqual(states, ["preparing", "wallet", "failed"]);
  assert.match(last.message, /declined/);
  assert.equal(last.hash, undefined);
});

test("sendWrite: finalized with an error, canceled, or never readable are all failures that keep the hash", async () => {
  const refused = await run(fakeClient({ execution: "FINISHED_WITH_ERROR" }));
  assert.equal(refused.last.phase, "failed");
  assert.match(refused.last.message, /contract refused/);
  assert.ok(refused.last.hash);
  const canceled = await run(fakeClient({ statuses: ["PENDING", "CANCELED"] }));
  assert.match(canceled.last.message, /canceled/);
  const disagree = await run(fakeClient({ consensus: "DISAGREE" }));
  assert.equal(disagree.last.phase, "failed");
  const silent = await sendWrite(fakeClient({ statuses: ["throw"] }), CALL, () => {}, { sleep: noSleep, maxPolls: 3 });
  assert.equal(silent.phase, "failed");
  assert.match(silent.message, /could not be read yet/);
  const hiccup = await run(fakeClient({ statuses: ["throw", "PENDING", "FINALIZED"] }));
  assert.equal(hiccup.last.phase, "finalized");
});

// ---- wallet ----------------------------------------------------------------
function fakeProvider({ chainId = "0x1", accounts = [A], knowsChain = true, reject = null } = {}) {
  const calls = [];
  let current = chainId;
  return {
    calls,
    request: async ({ method, params }) => {
      calls.push(method);
      if (reject === method) { const e = new Error("User rejected the request."); e.code = 4001; throw e; }
      if (method === "eth_requestAccounts") return accounts;
      if (method === "eth_chainId") return current;
      if (method === "wallet_switchEthereumChain") { if (!knowsChain) { const e = new Error("Unrecognized chain ID"); e.code = 4902; throw e; } current = params[0].chainId; return null; }
      if (method === "wallet_addEthereumChain") { knowsChain = true; return null; }
      throw new Error("unexpected " + method);
    },
  };
}

test("connectWallet: asks for an account, then switches to studionet (0xf22f)", async () => {
  assert.equal(chainParams(CHAIN).chainId, "0xf22f");
  const p = fakeProvider();
  assert.equal(await connectWallet(p, CHAIN), A);
  assert.deepEqual(p.calls, ["eth_requestAccounts", "eth_chainId", "wallet_switchEthereumChain", "eth_chainId"]);
  const already = fakeProvider({ chainId: "0xf22f" });
  assert.equal(await ensureChain(already, CHAIN), false);
  assert.deepEqual(already.calls, ["eth_chainId"]);
});

test("connectWallet: a wallet that does not know studionet gets it added, then switched", async () => {
  const p = fakeProvider({ knowsChain: false });
  await connectWallet(p, CHAIN);
  assert.deepEqual(p.calls, ["eth_requestAccounts", "eth_chainId", "wallet_switchEthereumChain", "wallet_addEthereumChain", "wallet_switchEthereumChain", "eth_chainId"]);
});

test("connectWallet: no provider, no account, or a declined switch are errors; a decline is not retried as an add", async () => {
  await assert.rejects(connectWallet(null, CHAIN), /No wallet was found/);
  await assert.rejects(connectWallet(fakeProvider({ accounts: [] }), CHAIN), /no account/);
  const p = fakeProvider({ reject: "wallet_switchEthereumChain" });
  await assert.rejects(connectWallet(p, CHAIN), /rejected/);
  assert.equal(p.calls.includes("wallet_addEthereumChain"), false);
});

test("the page scripts never use HTML strings or inline handlers", async () => {
  for (const file of ["docs/app.js", "docs/chain.js"]) {
    const src = await readFile(path.join(ROOT, file), "utf-8");
    assert.ok(!/\.(innerHTML|outerHTML)\b|insertAdjacentHTML|document\.write|\beval\(|new Function\(/.test(src), file);
  }
  const html = await readFile(path.join(ROOT, "docs", "index.html"), "utf-8");
  assert.ok(!/\son[a-z]+\s*=/i.test(html.replace(/<style>[\s\S]*?<\/style>/, "")), "inline event handler in index.html");
  assert.ok(!/<script>(?!\s*<\/script>)/.test(html), "inline script block in index.html");
  assert.match(html, /esm\.sh|app\.js/);
  const app = await readFile(path.join(ROOT, "docs", "app.js"), "utf-8");
  assert.match(app, /https:\/\/esm\.sh\/genlayer-js@2\.2\.0"/);
});
