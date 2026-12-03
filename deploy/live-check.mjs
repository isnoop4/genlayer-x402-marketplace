// NOTE: this script was written for the Milestone 1 contract (one global
// gateway set with set_gateway, one global dispute window) and is kept as the
// record of how live-check-results.json was produced. It does NOT run against
// the Milestone 2 contract and refuses to start on one; a Milestone 2 live
// check has to register gateways per listing instead.
//
// Live check of Gen402 Milestone 1 on studionet: escrow with a dispute
// window, on-chain call tickets, and refund of the unused portion.
// Starts real gateway processes, uses throwaway accounts for the gateway,
// buyer, attacker and a second seller, and records every result (public data
// only) in live-check-results.json.
//
// Usage:
//   CONTRACT=0x... OWNER_PRIVATE_KEY=0x<contract owner key> node deploy/live-check.mjs
//
// OWNER_PRIVATE_KEY (the owner is also the seller of listings #1-#3) is used
// for: set_gateway(<throwaway gateway>), one withdraw that must be refused
// inside the dispute window, and one withdraw after a MATCH verdict. It is
// read from the environment only and never printed, logged or written; the
// gateway child processes do not receive it.
//
// Throwaway accounts are generated in memory, funded through Studio's
// sim_fundAccount, and their keys and ticket secrets are discarded on exit.
// Every write is sent once, one at a time; nothing is re-sent. The run stops
// at the first rate-limit answer instead of retrying.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  EXPLORER, RPC_URL, addr, clientFor, fund, read, readJson, requireContract, requireKey, sleep, txInfo, write, writeExpectingRefusal,
} from "./lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONTRACT = requireContract();
const OWNER_KEY = requireKey("OWNER_PRIVATE_KEY");
const OUT_FILE = path.resolve(ROOT, process.env.OUT_FILE || "live-check-results.json");
const PAUSE_MS = Number(process.env.PAUSE_MS || 20000);
const PAYWALL = 1; // BTC Price Snapshot, 1 GEN once
const METERED = 2; // Jakarta Weather Now, 0.1 GEN per credit
const PORTS = { registered: 8794, noKey: 8795 };
const TENTH = 10n ** 17n;

const keys = { gateway: generatePrivateKey(), buyer: generatePrivateKey(), attacker: generatePrivateKey(), seller: generatePrivateKey() };
const A = Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, privateKeyToAccount(v).address]));
const C = Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, clientFor(v)]));
C.owner = clientFor(OWNER_KEY);
A.owner = privateKeyToAccount(OWNER_KEY).address;
const reader = C.buyer;

const newSecret = () => { const s = "0x" + randomBytes(32).toString("hex"); return { s, c: createHash("sha256").update(Buffer.from(s.slice(2), "hex")).digest("hex") }; };

const results = {
  network: "studionet", chainId: 61999, contract: CONTRACT, explorer: `${EXPLORER}/address/${CONTRACT}`,
  startedAt: new Date().toISOString(),
  accounts: { owner_and_seller_of_listings_1_to_3: A.owner, gateway: A.gateway, buyer: A.buyer, attacker: A.attacker, second_seller: A.seller },
  transactions: {}, checks: [],
};
const save = () => writeFile(OUT_FILE, JSON.stringify(results, null, 2) + "\n");

// Balances straight from the chain. A payout counts only if the GEN arrived:
// the contract's balance must fall by exactly the amount and the payee's
// must rise by it (less the fee of the transaction the payee sent itself).
async function balanceOf(address) {
  const r = await fetch(RPC_URL, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [address, "latest"] }) });
  const j = await r.json();
  if (j.error) throw new Error("eth_getBalance failed: " + j.error.message);
  return BigInt(j.result);
}
async function paidWrite(client, payee, amount, fn, args = []) {
  const before = { payee: await balanceOf(payee), contract: await balanceOf(CONTRACT) };
  const info = await write(client, CONTRACT, fn, args);
  const after = { payee: await balanceOf(payee), contract: await balanceOf(CONTRACT) };
  const payeeChange = after.payee - before.payee, contractChange = after.contract - before.contract;
  const slack = 2000000000000000n; // 0.002 GEN
  const arrived = contractChange === -amount && payeeChange >= amount - slack && payeeChange <= amount + slack;
  const str = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v.toString()]));
  const payout = { payee, amount: amount.toString(), payeeIsSender: true, before: str(before), after: str(after),
    payeeChange: payeeChange.toString(), contractChange: contractChange.toString(), arrived };
  console.log(`     balance: payee ${payeeChange} wei, contract ${contractChange} wei, arrived ${arrived}`);
  return { info, payout };
}

async function tx(label, client, fn, args = [], value = 0n) {
  console.log(`  -> ${label}`);
  try {
    const info = await write(client, CONTRACT, fn, args, value);
    results.transactions[label] = info;
    await save();
    console.log(`     ${info.tx} ${info.status} / ${info.consensus} / ${info.execution}`);
    await sleep(PAUSE_MS);
    return info;
  } catch (e) {
    results.transactions[label] = { error: String(e.message).replace(/\s+/g, " ").slice(0, 300), ...(e.info || {}) };
    await save();
    throw e;
  }
}
const access = (who, id) => readJson(reader, CONTRACT, "get_access", [addr(who), id]);
const escrow = (who) => readJson(reader, CONTRACT, "seller_escrow", [addr(who)]);
const ticket = async (id) => { const raw = await read(reader, CONTRACT, "get_ticket", [id]); return raw ? JSON.parse(raw) : null; };
const ticketId = async (who, commit) => Number(await read(reader, CONTRACT, "find_ticket", [addr(who), commit]));

function get(port, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: pathname, method: "GET", headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf-8") }));
    });
    req.on("error", reject);
    req.end();
  });
}
const withTicket = (port, listing, id, secret) => get(port, `/data/${listing}`, { "X-Ticket": String(id), "X-Ticket-Secret": secret });
const looksLikeData = (r) => r.status === 200 && /^[\[{]/.test(r.body.trim()) && !r.body.includes('"error"');
function summary(r) {
  return {
    http: r.status,
    reason: r.headers["x-gen402-reason"] || null,
    consumptionTx: r.headers["x-gen402-consumption"] || null,
    dataReleased: looksLikeData(r),
    bodySample: looksLikeData(r) ? r.body.slice(0, 90) : undefined,
  };
}
async function check(name, expect, fn) {
  const entry = { name, expect };
  try {
    const { pass, ...detail } = await fn();
    Object.assign(entry, detail, { pass: Boolean(pass) });
  } catch (e) {
    Object.assign(entry, { pass: false, error: String(e && e.message ? e.message : e).replace(/\s+/g, " ").slice(0, 300) });
  }
  results.checks.push(entry);
  await save();
  console.log(`${entry.pass ? "PASS" : "FAIL"}  ${name}${entry.error ? "  — " + entry.error : ""}`);
  if (/rate limit|\b429\b/i.test(JSON.stringify(entry))) throw new Error("Studio RPC rate limit reached; stopping without retrying");
  await sleep(PAUSE_MS);
  return entry;
}

const children = [];
function startGateway(port, gatewayKey) {
  const env = { ...process.env, PORT: String(port), CONTRACT_ADDRESS: CONTRACT, RPC_URL, GATEWAY_ID: `http://127.0.0.1:${port}` };
  delete env.OWNER_PRIVATE_KEY; // the gateway never sees the owner key
  delete env.PRIVATE_KEY;
  delete env.GATEWAY_PRIVATE_KEY;
  if (gatewayKey) env.GATEWAY_PRIVATE_KEY = gatewayKey;
  const child = spawn(process.execPath, [path.join(ROOT, "gateway", "server.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (d) => process.stdout.write(`    [gw:${port}] ${d}`));
  child.stderr.on("data", (d) => process.stdout.write(`    [gw:${port}] ${d}`));
  children.push(child);
}
async function waitUp(port) {
  for (let i = 0; i < 60; i += 1) {
    try { if ((await get(port, "/health")).status === 200) return; } catch { /* not yet */ }
    await sleep(500);
  }
  throw new Error(`gateway on ${port} did not start`);
}
const stopAll = () => { for (const c of children) c.kill("SIGTERM"); };
process.on("exit", stopAll);

try {
  const config = await readJson(reader, CONTRACT, "get_config");
  if (config.version !== "milestone-1") throw new Error(`this live check targets the Milestone 1 contract; ${CONTRACT} reports ${config.version}`);
  results.disputeWindowSeconds = config.dispute_window_seconds;
  console.log(`Contract ${CONTRACT} · window ${config.dispute_window_seconds}s · gateway ${A.gateway} · buyer ${A.buyer}`);

  // ---------------------------------------------------------------- setup
  for (const who of ["gateway", "buyer", "attacker", "seller"]) { await fund(A[who], 10); await sleep(2500); }
  await tx("set_gateway (owner)", C.owner, "set_gateway", [addr(A.gateway)]);
  // A second seller lists a source that does NOT match its description: the
  // refund demo. (Listings #1-#3 stay honest.)
  await tx("create_listing #4 (second seller, wrong source on purpose)", C.seller, "create_listing", [
    "Gold Spot Price in IDR",
    "Daily gold spot price per gram in Indonesian rupiah (IDR) with the 24h change, as JSON.",
    "https://api.open-meteo.com/v1/forecast?latitude=-6.2&longitude=106.8&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m",
    1, TENTH,
  ]);
  const BAD = (await readJson(reader, CONTRACT, "get_config")).listings;
  results.badListingId = BAD;
  await tx("buy_access(1) 1 GEN (buyer)", C.buyer, "buy_access", [PAYWALL], 10n * TENTH);
  await tx("buy_credits(2, 3) 0.3 GEN (buyer)", C.buyer, "buy_credits", [METERED, 3], 3n * TENTH);
  await tx(`buy_credits(${BAD}, 4) 0.4 GEN (buyer)`, C.buyer, "buy_credits", [BAD, 4], 4n * TENTH);

  // ------------------------------------------- 1. escrow: dispute window
  await check("escrow: seller withdraw inside the dispute window", "refused; 1.3 GEN stays held, nothing withdrawable", async () => {
    const before = await escrow(A.owner);
    const r = await writeExpectingRefusal(C.owner, CONTRACT, "withdraw", []);
    results.transactions["withdraw inside the window (owner/seller) — must be refused"] = r;
    const after = await escrow(A.owner);
    return { escrowBefore: before, refusal: r, escrowAfter: after,
      pass: r.refused && r.simulationRefused && before.withdrawable_now === 0 && after.held === before.held && BigInt(after.held) >= 13n * TENTH };
  });

  // ---------------------------------------------------- 2. call tickets
  const s = { m1: newSecret(), m2: newSecret(), p1: newSecret(), b1: newSecret(), b2: newSecret(), b3: newSecret(), atk: newSecret() };
  await tx("reserve_calls(2, 2 commitments) (buyer)", C.buyer, "reserve_calls", [METERED, `${s.m1.c},${s.m2.c}`]);
  await tx("reserve_calls(1, 1 commitment) (buyer, paywall)", C.buyer, "reserve_calls", [PAYWALL, s.p1.c]);
  await tx(`reserve_calls(${BAD}, 3 commitments) (buyer)`, C.buyer, "reserve_calls", [BAD, `${s.b1.c},${s.b2.c},${s.b3.c}`]);
  const T = {};
  for (const k of ["m1", "m2", "p1", "b1", "b2", "b3"]) { T[k] = await ticketId(A.buyer, s[k].c); await sleep(2500); }
  results.tickets = T;
  await save();

  await check("tickets: reservation deducted the calls on-chain", "listing #2: 3 credits -> 1 left, 2 open tickets", async () => {
    const rec = await access(A.buyer, METERED);
    return { access: { calls_left: rec.calls_left, open_tickets: rec.open_tickets }, pass: rec.calls_left === 1 && rec.open_tickets === 2 && T.m1 > 0 && T.m2 > 0 };
  });

  startGateway(PORTS.registered, keys.gateway);
  startGateway(PORTS.noKey, null);
  await Promise.all(Object.values(PORTS).map(waitUp));
  const GW = PORTS.registered;

  await check("no ticket", "402 with the x402 price, no data", async () => {
    const r = await get(GW, `/data/${METERED}`);
    return { ...summary(r), pass: r.status === 402 && !looksLikeData(r) };
  });
  await check("first flow: the buyer's real purchase tx hash + address, no ticket", "402, no data", async () => {
    const presented = results.transactions["buy_credits(2, 3) 0.3 GEN (buyer)"].tx;
    const r = await get(GW, `/data/${METERED}`, { "X-Payment": presented, "X-Buyer": A.buyer });
    return { ...summary(r), presentedTx: presented, pass: r.status === 402 && !looksLikeData(r) };
  });
  await check("ticket of another buyer: attacker presents the buyer's (public) ticket id with their own secret", "401, no data, ticket still OPEN", async () => {
    const r = await withTicket(GW, METERED, T.m1, s.atk.s);
    const t = await ticket(T.m1);
    return { ...summary(r), ticketId: T.m1, ticketStateAfter: t.state, pass: r.status === 401 && !looksLikeData(r) && t.state === "OPEN" };
  });
  await check("ticket of another buyer: attacker with no credits tries to reserve a ticket", "refused by the contract", async () => {
    const r = await writeExpectingRefusal(C.attacker, CONTRACT, "reserve_calls", [METERED, s.atk.c]);
    results.transactions["reserve_calls(2) by the attacker — must be refused"] = r;
    const found = await ticketId(A.attacker, s.atk.c);
    return { refusal: r, attackerTicket: found, pass: r.refused && r.simulationRefused && found === 0 };
  });
  await check("gateway without a key", "503, no data, ticket still OPEN", async () => {
    const r = await withTicket(PORTS.noKey, METERED, T.m1, s.m1.s);
    const t = await ticket(T.m1);
    return { ...summary(r), ticketStateAfter: t.state, pass: r.status === 503 && !looksLikeData(r) && t.state === "OPEN" };
  });
  await check("ticket request #1 (metered)", "200 with data only after consume_ticket is FINALIZED; ticket CONSUMED", async () => {
    const r = await withTicket(GW, METERED, T.m1, s.m1.s);
    const sum = summary(r);
    const consumption = sum.consumptionTx ? await txInfo(reader, sum.consumptionTx) : null;
    const t = await ticket(T.m1);
    return { ...sum, ticketId: T.m1, consumption, ticketStateAfter: t.state,
      pass: looksLikeData(r) && consumption && consumption.status === "FINALIZED" && consumption.execution === "FINISHED_WITH_RETURN" && t.state === "CONSUMED" };
  });
  await check("replay: the same ticket and secret again", "401, no data", async () => {
    const r = await withTicket(GW, METERED, T.m1, s.m1.s);
    return { ...summary(r), ticketId: T.m1, pass: r.status === 401 && !looksLikeData(r) };
  });
  await check("replay on-chain: consume_ticket for the consumed ticket sent directly by the gateway account", "refused by the contract", async () => {
    const r = await writeExpectingRefusal(C.gateway, CONTRACT, "consume_ticket", [T.m1, s.m1.s]);
    results.transactions["consume_ticket replay (gateway account) — must be refused"] = r;
    return { refusal: r, pass: r.refused && r.simulationRefused };
  });
  await check("concurrent: 3 simultaneous requests with ONE reserved ticket", "exactly one served; 1 unreserved credit untouched", async () => {
    const rs = await Promise.all([1, 2, 3].map(() => withTicket(GW, METERED, T.m2, s.m2.s)));
    const rec = await access(A.buyer, METERED);
    const served = rs.filter(looksLikeData).length;
    return { requests: rs.map(summary), served, access: { calls_left: rec.calls_left, open_tickets: rec.open_tickets, consumed: rec.consumed },
      pass: served === 1 && rec.calls_left === 1 && rec.open_tickets === 0 && rec.consumed === 2 };
  });
  await check("paywall-once: free ticket on listing #1", "200 with data after a FINALIZED consumption; access still unlimited", async () => {
    const r = await withTicket(GW, PAYWALL, T.p1, s.p1.s);
    const sum = summary(r);
    const consumption = sum.consumptionTx ? await txInfo(reader, sum.consumptionTx) : null;
    const rec = await access(A.buyer, PAYWALL);
    return { ...sum, consumption, unlimitedAfter: rec.unlimited, pass: looksLikeData(r) && consumption && consumption.status === "FINALIZED" && rec.unlimited === true };
  });

  // ------------------------- 3. refund of the unused portion + frozen escrow
  await check(`bad listing #${BAD}: one of the 3 reserved calls is consumed`, "200 (the gateway serves what the seller's URL returns)", async () => {
    const r = await withTicket(GW, BAD, T.b1, s.b1.s);
    const sum = summary(r);
    const consumption = sum.consumptionTx ? await txInfo(reader, sum.consumptionTx) : null;
    return { ...sum, consumption, pass: looksLikeData(r) && consumption && consumption.status === "FINALIZED" };
  });
  await tx(`verify_delivery(${BAD}) (buyer pays the fee)`, C.buyer, "verify_delivery", [BAD]);
  const badVerdict = JSON.parse(await read(reader, CONTRACT, "get_verdict", [BAD]));
  await check(`verify_delivery(${BAD})`, "validators agree on MISMATCH or UNREACHABLE", async () => (
    { verdict: badVerdict.verdict, confidence: badVerdict.confidence, reason: String(badVerdict.reason).slice(0, 200), pass: ["MISMATCH", "UNREACHABLE"].includes(badVerdict.verdict) }
  ));
  await check("escrow: the seller of the bad listing tries to withdraw before the buyer asks for a refund", "refused; 0.4 GEN frozen by the verdict", async () => {
    const before = await escrow(A.seller);
    const r = await writeExpectingRefusal(C.seller, CONTRACT, "withdraw", []);
    results.transactions["withdraw by the bad listing's seller — must be refused"] = r;
    const after = await escrow(A.seller);
    return { escrowBefore: before, refusal: r, escrowAfter: after,
      pass: r.refused && r.simulationRefused && BigInt(before.frozen_by_verdict) === 4n * TENTH && BigInt(after.held) === 4n * TENTH };
  });
  await check("partial refund: 4 credits bought, 1 consumed -> refund of the 3 unused (2 open tickets + 1 credit)", "refund 0.3 GEN; seller keeps 0.1 GEN; open tickets voided", async () => {
    const quoted = String(await read(reader, CONTRACT, "refundable", [addr(A.buyer), BAD]));
    const { info, payout } = await paidWrite(C.buyer, A.buyer, 3n * TENTH, "request_refund", [BAD]);
    results.transactions[`request_refund(${BAD}) (buyer)`] = info;
    const rec = await access(A.buyer, BAD);
    const sellerSide = await escrow(A.seller);
    const t = await ticket(T.b2);
    return { refundableBefore: quoted, refundTx: info, payout, accessAfter: { calls_left: rec.calls_left, open_tickets: rec.open_tickets, refunded: String(rec.refunded), consumed: rec.consumed },
      sellerEscrowAfter: sellerSide, openTicketAfter: { id: T.b2, state: t.state, usable: t.usable },
      pass: payout.arrived && BigInt(quoted) === 3n * TENTH && BigInt(rec.refunded) === 3n * TENTH && rec.calls_left === 0 && rec.open_tickets === 0
        && BigInt(sellerSide.available) === TENTH && BigInt(sellerSide.held) === 0n && t.usable === false };
  });
  await check("a ticket voided by the refund", "402, no data", async () => {
    const r = await withTicket(GW, BAD, T.b2, s.b2.s);
    return { ...summary(r), ticketId: T.b2, pass: r.status === 402 && !looksLikeData(r) };
  });
  await check("second refund request", "refused by the contract (nothing left to refund)", async () => {
    const r = await writeExpectingRefusal(C.buyer, CONTRACT, "request_refund", [BAD]);
    results.transactions["request_refund again — must be refused"] = r;
    return { refusal: r, pass: r.refused && r.simulationRefused };
  });
  await check("the bad listing's seller withdraws the price of the one delivered call", "0.1 GEN paid out, nothing left", async () => {
    const { info, payout } = await paidWrite(C.seller, A.seller, TENTH, "withdraw", []);
    results.transactions["withdraw 0.1 GEN (bad listing's seller)"] = info;
    const after = await escrow(A.seller);
    return { withdrawTx: info, payout, escrowAfter: after, pass: payout.arrived && BigInt(after.available) === 0n && BigInt(after.held) === 0n };
  });

  // -------------------------------- 4. MATCH verdict releases escrow early
  await tx("verify_delivery(1) (buyer pays the fee)", C.buyer, "verify_delivery", [PAYWALL]);
  const goodVerdict = JSON.parse(await read(reader, CONTRACT, "get_verdict", [PAYWALL]));
  await check("escrow: MATCH verdict on listing #1 releases that purchase before the window ends", "seller withdraws exactly 1 GEN; listing #2's 0.3 GEN stays held", async () => {
    const before = await escrow(A.owner);
    const { info, payout } = await paidWrite(C.owner, A.owner, 10n * TENTH, "withdraw", []);
    results.transactions["withdraw after MATCH on listing #1 (owner/seller)"] = info;
    const after = await escrow(A.owner);
    return { verdict: goodVerdict.verdict, confidence: goodVerdict.confidence, escrowBefore: before, withdrawTx: info, payout, escrowAfter: after,
      pass: payout.arrived && goodVerdict.verdict === "MATCH" && BigInt(before.withdrawable_now) === 10n * TENTH && BigInt(before.held) - BigInt(after.held) === 10n * TENTH && BigInt(after.inside_window) >= 3n * TENTH };
  });
} catch (e) {
  results.fatal = String(e && e.message ? e.message : e).replace(/\s+/g, " ").slice(0, 400);
  console.error("FATAL:", results.fatal);
} finally {
  stopAll();
  results.finishedAt = new Date().toISOString();
  results.passed = results.checks.filter((c) => c.pass).length;
  results.failed = results.checks.filter((c) => !c.pass).length;
  await save();
  console.log(`\n${results.passed} passed, ${results.failed} failed${results.fatal ? " (fatal: " + results.fatal + ")" : ""} — ${path.basename(OUT_FILE)}`);
  process.exit(results.failed === 0 && !results.fatal ? 0 : 1);
}
