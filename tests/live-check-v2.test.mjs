// Dry run of deploy/live-check-v2.mjs against the REAL contract, executed in
// gltest direct mode through tests/helpers/direct_bridge.py. Offline: no
// network, no key, web + LLM answers mocked. It proves the script's call
// order, arguments and pass conditions match the contract; it cannot prove
// fees, validators or real payouts on studionet.
import test from "node:test";
import assert from "node:assert/strict";
import { bridgeAvailable, createDirectChain, shareFaucet } from "./helpers/direct-chain.mjs";
import { LISTINGS, runLiveCheck, scrubJournal } from "../deploy/live-check-v2.mjs";
import { A, GEN, PendingError, UnknownOutcomeError, memoryStore, openJournal } from "../deploy/v2-helpers.mjs";

const skip = bridgeAvailable() ? false : "needs the project's .venv (gltest direct mode)";
const VERDICTS = [["Gold Spot Price", "MISMATCH"], [".*", "MATCH"]];
const quiet = () => {};

async function world({ verdicts = VERDICTS, seedProduction = false } = {}) {
  const test_ = await createDirectChain({ label: "test", verdicts });
  const prod = await createDirectChain({ label: "prod", verdicts });
  shareFaucet(test_, prod);
  if (seedProduction) {
    // What deploy.mjs leaves behind: real listings whose gateway is the seller.
    const owner = prod.newAccount();
    await prod.fund(owner.address, 5);
    for (const l of [LISTINGS.paywall, LISTINGS.metered]) {
      await prod.send({ from: owner.address, fn: "create_listing", args: [l.title.replace(" (live check)", ""), l.description, l.data_url, l.model, l.price, A("0x" + "0".repeat(40)), "", 86400] });
    }
    prod.calls.sends = 0;
  }
  return { test: test_, prod, close: () => { test_.close(); prod.close(); } };
}
const failures = (r) => r.checks.filter((c) => !c.pass).map((c) => `${c.name}: ${c.error || JSON.stringify(c).slice(0, 300)}`);

test("CORE_ON=prod: the whole core suite on one instance, the wrong listing only on the test instance", { skip }, async () => {
  const w = await world();
  try {
    const r = await runLiveCheck({ chains: w, journal: openJournal(memoryStore(), {}), coreOn: "prod", log: quiet });
    assert.deepEqual(failures(r), []);
    assert.equal(r.checks.length, 17);
    assert.equal(r.failed, 0);
    assert.equal(w.prod.calls.sends, 14);
    assert.equal(w.test.calls.sends, 8);
    assert.equal(Object.keys(r.transactions).length, 22);
    const by = (text) => r.checks.find((c) => c.name.includes(text));

    // The wrong listing never touches the production instance.
    assert.ok(by("deliberately wrong").contract === w.test.contract);
    for (const [label, t] of Object.entries(r.transactions)) {
      if (/wrong listing|wrong source|request_refund|consumed call only/.test(label)) assert.equal(t.contract, w.test.contract, label);
    }
    // Payouts: recipient and contract balances both moved by the amount.
    const withdraw = by("seller withdraw after MATCH");
    assert.equal(withdraw.payout.amount, (GEN / 2n).toString());
    assert.equal(withdraw.payout.contractChange, (-GEN / 2n).toString());
    assert.equal(withdraw.payout.payeeIsSender, true);
    assert.ok(BigInt(withdraw.payout.payeeChange) < GEN / 2n && BigInt(withdraw.payout.payeeChange) > GEN / 2n - 2n * 10n ** 15n, "the seller paid its own fee");
    assert.equal(withdraw.escrowAfter.held, 1000000000000000000);
    const refund = by("partial refund");
    assert.equal(refund.payout.amount, (3n * GEN / 10n).toString());
    assert.equal(refund.payout.arrived, true);
    assert.equal(by("keeps only the consumed call").payout.amount, (GEN / 10n).toString());
    // Window and hold clock.
    const win = by("set_listing_window");
    assert.equal(win.olderPurchase.window, 3600);
    assert.equal(win.newerPurchase.window, 7200);
    const clock = by("restarts the hold clock");
    assert.equal(clock.releaseDue.first.after, clock.gatewayChangedAt + 3600);
    assert.equal(clock.releaseDue.second.after, clock.gatewayChangedAt + 7200);
    assert.ok(clock.releaseDue.first.after > clock.releaseDue.first.before);
    // Refusals are real refusals.
    for (const text of ["not the listing's gateway", "cannot withdraw while", "wrong listing cannot withdraw"]) {
      assert.equal(by(text).refusal.refused, true, text);
      assert.equal(by(text).refusal.execution, "FINISHED_WITH_ERROR");
    }
    assert.match(by("not the listing's gateway").refusal.simulation, /Only the gateway of this listing/);
    // Accounts are listed by address only.
    assert.deepEqual(Object.keys(r.accounts).sort(), ["badSeller", "buyer", "gateway", "gateway2", "seller"]);
    assert.doesNotMatch(JSON.stringify(r), /"key"|"secret"/);
  } finally { w.close(); }
});

test("CORE_ON=test (default): scripted listings stay off production, which gets a buyer-side smoke check", { skip }, async () => {
  const w = await world({ seedProduction: true });
  try {
    const r = await runLiveCheck({ chains: w, journal: openJournal(memoryStore(), {}), log: quiet });
    assert.deepEqual(failures(r), []);
    assert.equal(r.checks.length, 21);
    assert.equal(w.prod.calls.sends, 4, "production: buy credits, reserve, refused consume, verify_delivery");
    assert.equal(w.test.calls.sends, 22);
    const config = await w.prod.readJson("get_config", []);
    assert.equal(config.listings, 2, "no listing was added to the production instance");
    assert.equal(r.checks.filter((c) => c.instance === "production").length, 4);
    assert.ok(r.checks.filter((c) => c.instance === "test").every((c) => c.name.startsWith("Test instance · ")));
  } finally { w.close(); }
});

test("EXPECTED_DEPLOYER is checked against the production instance", { skip }, async () => {
  const w = await world({ seedProduction: true });
  try {
    const r = await runLiveCheck({ chains: { prod: w.prod, test: w.test }, journal: openJournal(memoryStore(), {}), expectedDeployer: "0x" + "1".repeat(40), log: quiet });
    assert.equal(r.checks[0].pass, false);
    assert.match(r.checks[0].name, /production instance is the milestone-2 contract/);
  } finally { w.close(); }
});

test("resume: a run stopped while a transaction was pending confirms it and sends every transaction exactly once", { skip }, async () => {
  const w = await world();
  try {
    const store = memoryStore();
    let waits = 0;
    w.prod.hooks.beforeWait = () => { waits += 1; if (waits === 6) throw new PendingError("still pending"); };
    await assert.rejects(runLiveCheck({ chains: w, journal: openJournal(store, {}), coreOn: "prod", log: quiet }), PendingError);
    const sentBefore = w.prod.calls.sends;
    assert.equal(sentBefore, 6);
    const saved = JSON.parse(store.text);
    const pending = Object.entries(saved.steps).filter(([, s]) => s.state === "sent");
    assert.equal(pending.length, 1, "exactly one transaction is recorded as sent but unconfirmed");

    const lines = [];
    const journal = openJournal(store, {});
    assert.equal(journal.resumed, true);
    const r = await runLiveCheck({ chains: w, journal, coreOn: "prod", log: (l) => lines.push(l) });
    assert.deepEqual(failures(r), []);
    assert.equal(r.checks.length, 17);
    assert.equal(w.prod.calls.sends, 14, "no transaction was sent twice");
    assert.equal(w.test.calls.sends, 8);
    assert.ok(lines.some((l) => l.includes("confirming the transaction sent earlier") && l.includes(pending[0][1].hash)));
    assert.equal(r.resumed, true);

    // When the run is over, what was only needed to resume is removed.
    assert.match(store.text, /"key"/);
    scrubJournal(journal);
    assert.doesNotMatch(store.text, /"key"/);
    assert.doesNotMatch(store.text, /"secret"/);
    assert.ok(JSON.parse(store.text).finishedAt);
  } finally { w.close(); }
});

test("resume: a send whose hash was lost is not repeated — the run stops with an unknown outcome", { skip }, async () => {
  const w = await world();
  try {
    const store = memoryStore();
    let sends = 0;
    w.test.hooks.afterSend = () => { sends += 1; if (sends === 2) throw new Error("connection dropped after submit"); };
    const first = await runLiveCheck({ chains: { prod: null, test: w.test }, journal: openJournal(store, {}), smoke: false, log: quiet });
    assert.ok(first.failed > 0, "the interrupted step fails its check");
    const sentBefore = w.test.calls.sends;
    w.test.hooks.afterSend = null;
    await assert.rejects(runLiveCheck({ chains: { prod: null, test: w.test }, journal: openJournal(store, {}), smoke: false, log: quiet }), UnknownOutcomeError);
    assert.equal(w.test.calls.sends, sentBefore, "nothing was sent on the resumed run");
  } finally { w.close(); }
});

test("a wrong listing that validators call MATCH fails its checks and pays no refund", { skip }, async () => {
  const w = await world({ verdicts: [[".*", "MATCH"]] });
  try {
    const r = await runLiveCheck({ chains: { prod: null, test: w.test }, journal: openJournal(memoryStore(), {}), smoke: false, log: quiet });
    const failed = r.checks.filter((c) => !c.pass).map((c) => c.name);
    assert.ok(failed.some((n) => n.includes("verify_delivery on the wrong listing")));
    assert.ok(failed.some((n) => n.includes("partial refund")));
    const refund = r.checks.find((c) => c.name.includes("partial refund"));
    assert.equal(refund.payout === undefined || refund.payout.arrived === false, true);
    assert.equal(r.checks.filter((c) => c.name.includes("core") || !c.name.includes("wrong")).length > 0, true);
  } finally { w.close(); }
});

test("configuration: the wrong listing can never be aimed at production", async () => {
  const fake = (contract) => ({ contract });
  const journal = () => openJournal(memoryStore(), {});
  await assert.rejects(runLiveCheck({ chains: { prod: fake("0x1"), test: null }, journal: journal(), log: quiet }), /test instance is required/);
  await assert.rejects(runLiveCheck({ chains: { prod: fake("0xAA"), test: fake("0xaa") }, journal: journal(), log: quiet }), /two different instances/);
  await assert.rejects(runLiveCheck({ chains: { prod: null, test: fake("0x2") }, journal: journal(), coreOn: "prod", log: quiet }), /needs the production instance/);
  await assert.rejects(runLiveCheck({ chains: { prod: fake("0x1"), test: fake("0x2") }, journal: journal(), coreOn: "both", log: quiet }), /CORE_ON/);
});
