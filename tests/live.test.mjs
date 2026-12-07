// Focused checks for the page's live read (docs/live.js) against a fake chain:
// sequential calls, retries, the request budget, and all-or-nothing sections.
//   node --test tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readContractState, LIMITS, MAX_ATTEMPTS } from "../docs/live.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SELLER_A = "a".repeat(40), SELLER_B = "b".repeat(40);
const LISTINGS = [1, 2, 3, 4].map((id) => ({ id, seller: id === 4 ? SELLER_B : SELLER_A, title: "L" + id, model: 1, price_wei: "1" }));

function fakeChain({ failing = () => false, purchases = 3, tickets = 6 } = {}) {
  const log = []; let active = 0, maxActive = 0;
  const read = async (fn, args = []) => {
    log.push(fn + (args.length ? ":" + (typeof args[0] === "object" ? "addr" : args[0]) : ""));
    active++; maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 1));
    active--;
    if (failing(fn, args, log.length)) throw new Error("An unknown RPC error occurred.");
    if (fn === "list_listings") return JSON.stringify(LISTINGS);
    if (fn === "get_config") return JSON.stringify({ listings: 4, purchases, tickets, dispute_window_seconds: 86400 });
    if (fn === "contract_balance") return 1700000000000000000n;
    if (fn === "get_verdict") return args[0] === 1 ? JSON.stringify({ verdict: "MATCH", confidence: 92 }) : "";
    if (fn === "seller_escrow") return JSON.stringify({ held: "1", available: "0" });
    if (fn === "get_purchase") return JSON.stringify({ id: args[0] });
    if (fn === "get_ticket") return JSON.stringify({ id: args[0] });
    throw new Error("unexpected " + fn);
  };
  return { read, log, maxActive: () => maxActive };
}
const fast = { sleep: async () => {}, wrapAddress: (hex) => ({ hex }) };

test("a healthy read is complete, sequential and stays under the request allowance", async () => {
  const chain = fakeChain();
  const data = await readContractState(chain.read, fast);
  assert.equal(data.complete, true);
  assert.equal(data.listings.length, 4);
  assert.equal(data.purchases.data.length, 3);
  assert.deepEqual(data.tickets.data.map((t) => t.id), [6, 5, 4, 3]);
  assert.equal(data.escrow.data.length, 2);
  assert.equal(chain.maxActive(), 1, "never two calls at once");
  assert.equal(chain.log.length, 3 + 4 + 2 + 3 + LIMITS.tickets);
  assert.ok(chain.log.length <= MAX_ATTEMPTS);
});

test("a call that fails once is retried and the read is still complete", async () => {
  const seen = new Set();
  const chain = fakeChain({ failing: (fn, args) => { const k = fn + args[0]; if (fn === "get_ticket" && !seen.has(k)) { seen.add(k); return true; } return false; } });
  const data = await readContractState(chain.read, fast);
  assert.equal(data.complete, true);
  assert.equal(data.tickets.data.length, 4);
});

test("a section with one call that keeps failing is reported as not read, never as a partial list", async () => {
  const chain = fakeChain({ failing: (fn, args) => fn === "get_ticket" && args[0] === 4 });
  const data = await readContractState(chain.read, fast);
  assert.equal(data.complete, false);
  assert.equal(data.tickets.ok, false);
  assert.equal(data.tickets.data, null);
  assert.equal(data.purchases.ok, true);
  assert.equal(data.escrow.ok, true);
});

test("when the core calls fail the read throws (the page then shows the recorded snapshot)", async () => {
  const chain = fakeChain({ failing: () => true });
  await assert.rejects(readContractState(chain.read, fast), /unknown RPC error/);
  assert.equal(chain.log.length, 3, "one call, three attempts, then stop");
});

test("the request budget is never exceeded, even when everything after the core fails", async () => {
  const chain = fakeChain({ failing: (fn) => !["list_listings", "get_config", "contract_balance"].includes(fn) });
  const data = await readContractState(chain.read, fast);
  assert.equal(data.complete, false);
  assert.ok(chain.log.length <= MAX_ATTEMPTS, chain.log.length + " requests");
});

test("a call that never answers times out instead of hanging the page", async () => {
  const read = () => new Promise(() => {});
  await assert.rejects(readContractState(read, { ...fast, timeoutMs: 20, waits: [] }), /timed out/);
});

test("the recorded snapshot is complete: 3 listings, purchases, tickets, escrow and verdicts", async () => {
  const recorded = JSON.parse(await readFile(path.join(ROOT, "docs", "recorded.json"), "utf-8"));
  const snap = recorded.snapshot;
  assert.ok(snap && /^\d{4}-\d\d-\d\dT/.test(snap.readAt));
  assert.equal(snap.listings.length, 3);
  assert.equal(snap.purchases.length, Number(snap.config.purchases));
  assert.equal(snap.tickets.length, Number(snap.config.tickets));
  assert.ok(snap.escrow.length >= 1 && snap.escrow.every((s) => s.escrow && typeof s.escrow === "object"));
  assert.equal(Object.keys(snap.verdicts).length, 3);
  assert.equal(snap.verdicts["2"].verdict, "MATCH");
  for (const l of snap.listings) {
    assert.equal(l.gateway, snap.config.deployer);
    assert.ok(l.dispute_window >= snap.config.min_dispute_window_seconds);
    assert.ok(l.dispute_window <= snap.config.max_dispute_window_seconds);
  }
  assert.ok(!/private|secret"\s*:|0x[0-9a-f]{64}"\s*,\s*"key/i.test(JSON.stringify(snap.config)));
});
