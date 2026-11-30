// Gen402 project page (GitHub Pages). Reads the live studionet contract with
// a throwaway in-memory account (no wallet, read-only) and hands every piece
// of chain text to Gen402Render (render.js), which uses textContent only.
//
//   default   live read from studionet (docs/live.js: one call at a time,
//             retries, all-or-nothing per section); the recorded snapshot in
//             recorded.json, labelled with its time, wherever that fails
//   ?demo=1   no network read at all: sample data from demo-data.json
//             (clearly labelled on the page; for offline previews)
const R = window.Gen402Render;
const $ = (id) => document.getElementById(id);
const CONTRACT = document.body.dataset.contract;
const DEMO = new URLSearchParams(location.search).get("demo") === "1";
const MODEL = ["paywall", "metered", "subscription"];
import { readContractState, LIMITS } from "./live.js";
// A complete live read is reused for this long, so quick reloads of the page
// do not spend studionet's request allowance (about 30 a minute) again.
const REUSE_MS = 60000;
const CACHE_KEY = "gen402-live-v1:" + CONTRACT;

const out = $("out");
const outLabel = $("out-label");
let LISTINGS = [];
let RECORDED = null;

// ---- 402 answer, built in the browser exactly as the gateway returns it ----
function x402Body(l) {
  return {
    x402Version: 1,
    error: "Payment Required",
    accepts: [{
      scheme: "exact",
      network: "eip155:61999",
      asset: "GEN",
      amount: String(l.price_wei),
      payTo: CONTRACT,
      description: String(l.title) + " — " + R.priceText(l),
      mimeType: "application/json",
      maxTimeoutSeconds: 300,
      extra: {
        contract: CONTRACT,
        listingId: l.id,
        model: MODEL[l.model] || "unknown",
        howToPay: "Call buy_access(listingId) for paywall/subscription or buy_credits(listingId, credits) for metered, with value = price, and wait for finalization. The payment is held in escrow for the dispute window.",
        howToReserve: "Make a random 32-byte secret, call reserve_calls(listingId, sha256(secret) as 64 hex) from the buyer account (several commitments, comma-separated, reserve several calls), and wait for finalization. The call returns the ticket ids.",
        howToRequest: "GET /data/<listingId> with X-Ticket: <ticket id> and X-Ticket-Secret: 0x<secret>. One ticket is one call. A transaction hash, an address or a ticket id alone is not accepted as proof.",
      },
    }],
  };
}
function show(label, body) {
  outLabel.textContent = label;
  out.textContent = body;
  try { $("console").scrollIntoView({ block: "nearest" }); } catch { /* not essential */ }
}
function reqNoTicket(id) {
  const l = LISTINGS.find((x) => Number(x.id) === id);
  if (!l) return;
  show("GET /data/" + id + " · HTTP 402", "GET /data/" + id + " (no ticket) — HTTP 402, as the gateway returns it\n" + JSON.stringify(x402Body(l), null, 2));
}
function howToRequest(id) {
  show("How to request listing #" + id, "This static page cannot serve paid data — that needs the gateway.\n\n"
    + "1. Run the gateway (GATEWAY_PRIVATE_KEY = the account registered with set_gateway):\n"
    + "   CONTRACT_ADDRESS=" + CONTRACT + " GATEWAY_PRIVATE_KEY=0x… node gateway/server.js\n\n"
    + "2. Make a secret and its commitment:\n"
    + "   node gateway/client.mjs new-secret\n\n"
    + "3. Reserve a call for listing #" + id + " from the buyer account (after paying):\n"
    + "   CONTRACT=" + CONTRACT + " PRIVATE_KEY=0x… node deploy/interact.mjs reserve " + id + " <commitment>\n\n"
    + "4. Request with the ticket id printed in step 3:\n"
    + "   TICKET_" + "SECRET=0x… node gateway/client.mjs http://localhost:8787 " + id + " <ticket id>\n\n"
    + "The gateway consumes the ticket on-chain and answers after that is finalized.\n"
    + "The same ticket again returns 401. A tx hash and an address alone return 402.");
}
function drawListings() {
  if (!LISTINGS.length) return R.renderState(document, $("listings"), "empty", "No listings yet.");
  R.renderListings(document, $("listings"), LISTINGS, [
    { label: "Request without ticket", onClick: reqNoTicket },
    { label: "How to request", onClick: howToRequest },
  ]);
}
function setStatus(kind, message) {
  const node = $("status");
  node.className = "status" + (kind ? " " + kind : "");
  node.textContent = message;
}
const latest = (rows, max) => (Array.isArray(rows) ? [...rows] : [])
  .sort((a, b) => Number(b && b.id) - Number(a && a.id)).slice(0, max);
const titles = () => Object.fromEntries(LISTINGS.map((l) => [Number(l.id), l.title]));
const stamp = (iso) => String(iso || "").slice(0, 16).replace("T", " ") + " UTC";
const SNAP = () => (RECORDED && RECORDED.snapshot && typeof RECORDED.snapshot === "object" ? RECORDED.snapshot : null);
function note(id, message) {
  const node = $(id);
  if (!node) return;
  node.hidden = !message;
  node.textContent = message || "";
}
const recordedNote = () => "Recorded snapshot from " + stamp(SNAP().readAt) + ", not a live read. Reload to try the live read again.";

// ---- drawing: every section takes complete data, live or recorded ----
function drawMarket(listings, verdicts, config, balance, recorded) {
  LISTINGS = (listings || []).map((l) => ({ ...l, verdict: (verdicts || {})[String(l.id)] || null }));
  drawListings();
  const cfg = config || {};
  const tag = recorded ? " (recorded)" : "";
  R.renderStats(document, $("stats"), [
    { label: "Listings", value: String(cfg.listings ?? LISTINGS.length), hint: "across three pricing models" + tag },
    { label: "Purchases", value: String(cfg.purchases ?? "—"), hint: "recorded on-chain" + tag },
    { label: "Call tickets", value: String(cfg.tickets ?? "—"), hint: "issued to date" + tag },
    { label: "Held by the contract", value: R.genText(balance), hint: "escrow and unclaimed balances" + tag },
    { label: "Dispute window", value: R.durationText(cfg.dispute_window_seconds ?? (RECORDED && RECORDED.disputeWindowSeconds)), hint: "before sellers can withdraw" },
  ]);
}
function drawSection(name, rows) {
  if (name === "escrow") R.renderEscrow(document, $("escrow"), rows);
  if (name === "purchases") R.renderPurchases(document, $("purchases"), latest(rows, LIMITS.purchases), titles());
  if (name === "tickets") R.renderTickets(document, $("tickets"), latest(rows, LIMITS.tickets), titles());
}
// Live rows when the whole section was read, otherwise the recorded snapshot,
// otherwise a plain "could not be read" — never a partial list.
function drawLiveOrRecorded(name, result) {
  const snap = SNAP();
  if (result && result.ok) { drawSection(name, result.data); note("src-" + name, ""); return true; }
  if (snap && Array.isArray(snap[name])) { drawSection(name, snap[name]); note("src-" + name, recordedNote()); return false; }
  R.renderState(document, $(name), "error", "This section could not be read from studionet. Reload to try again.");
  note("src-" + name, "");
  return false;
}
function applyLive(data) {
  const snap = SNAP();
  const verdictsLive = data.verdicts && data.verdicts.ok;
  drawMarket(data.listings, verdictsLive ? data.verdicts.data : (snap && snap.verdicts) || {}, data.config, data.contract_balance, false);
  note("src-market", verdictsLive ? "" : (snap ? "Verdicts shown are the recorded snapshot from " + stamp(snap.readAt) + "; listings and totals are live." : "Verdicts could not be read; listings and totals are live."));
  let recordedSections = verdictsLive ? 0 : 1;
  for (const name of ["escrow", "purchases", "tickets"]) if (!drawLiveOrRecorded(name, data[name])) recordedSections++;
  return recordedSections;
}
function applyRecorded() {
  const snap = SNAP();
  if (!snap) {
    for (const id of ["escrow", "purchases", "tickets"]) R.renderState(document, $(id), "error", "This section could not be read from studionet. Reload to try again.");
    R.renderStats(document, $("stats"), [
      { label: "Listings", value: String(LISTINGS.length), hint: "recorded at deployment" },
      { label: "Purchases", value: "—", hint: "live read failed" },
      { label: "Call tickets", value: "—", hint: "live read failed" },
      { label: "Held by the contract", value: "—", hint: "live read failed" },
      { label: "Dispute window", value: R.durationText(RECORDED && RECORDED.disputeWindowSeconds), hint: "recorded at deployment" },
    ]);
    return false;
  }
  drawMarket(snap.listings, snap.verdicts, snap.config, snap.contract_balance, true);
  note("src-market", recordedNote());
  for (const name of ["escrow", "purchases", "tickets"]) { drawSection(name, snap[name]); note("src-" + name, recordedNote()); }
  return true;
}

// ---- live read (read-only, throwaway account, no wallet) ----
function hexToBytes(hex) {
  const body = String(hex).replace(/^0x/i, "");
  const bytes = new Uint8Array(body.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(body.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}
function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(what + " timed out")), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
async function readLive() {
  const sdk = "https://esm.sh/genlayer-js@2.2.0";
  const [{ createClient, createAccount, generatePrivateKey }, { studionet }, types] = await withTimeout(
    Promise.all([import(sdk), import(sdk + "/chains"), import(sdk + "/types").catch(() => ({}))]), 30000, "loading the GenLayer client");
  const client = createClient({ chain: studionet, account: createAccount(generatePrivateKey()) });
  const read = (functionName, args = []) => client.readContract({ address: CONTRACT, functionName, args });
  // Address arguments go in as CalldataAddress (20 raw bytes), as in the repo's scripts.
  const wrapAddress = types.CalldataAddress ? (hex) => new types.CalldataAddress(hexToBytes(hex)) : (hex) => hex;
  return readContractState(read, { wrapAddress });
}
function cached() {
  try {
    const entry = JSON.parse(sessionStorage.getItem(CACHE_KEY) || "null");
    if (entry && entry.data && Date.now() - Number(entry.at) < REUSE_MS) return entry;
  } catch { /* no storage: read again */ }
  return null;
}
function remember(data, at) {
  try { sessionStorage.setItem(CACHE_KEY, JSON.stringify({ at, data })); } catch { /* not essential */ }
}

// ---- page start ----
$("copy-contract").addEventListener("click", async () => {
  const button = $("copy-contract");
  try {
    await navigator.clipboard.writeText(CONTRACT);
    button.textContent = "Copied";
  } catch {
    button.textContent = "Select and copy";
  }
  setTimeout(() => { button.textContent = "Copy"; }, 1600);
});

for (const id of ["listings", "escrow", "purchases", "tickets", "activity", "checks"]) {
  R.renderState(document, $(id), "loading", "Loading…");
}

try {
  const r = await fetch("recorded.json", { cache: "no-store" });
  if (!r.ok) throw new Error("HTTP " + r.status);
  RECORDED = await r.json();
  // Listings and their buttons work from here on, whatever the live read does.
  const snap = SNAP();
  LISTINGS = ((snap && snap.listings) || RECORDED.listings || []).map((l) => ({ ...l, verdict: null }));
  drawListings();
  R.renderActivity(document, $("activity"), RECORDED.activity, 8);
  R.renderChecks(document, $("checks"), RECORDED.checks, 6);
  const passed = (RECORDED.checks || []).filter((c) => c.pass === true).length;
  $("checks-note").textContent = (RECORDED.checks || []).length
    ? passed + " of " + RECORDED.checks.length + " recorded checks pass"
      + (RECORDED.liveCheckStartedAt ? " · run started " + stamp(RECORDED.liveCheckStartedAt) : "")
    : "";
} catch (e) {
  for (const id of ["activity", "checks"]) R.renderState(document, $(id), "error", "Could not load the recorded activity (recorded.json).");
}

if (DEMO) {
  $("demo-banner").hidden = false;
  setStatus("", "Preview mode: sample data, nothing was read from the network.");
  try {
    const r = await fetch("demo-data.json", { cache: "no-store" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const d = await r.json();
    drawMarket(d.listings, d.verdicts, d.config, d.contract_balance, false);
    for (const name of ["escrow", "purchases", "tickets"]) drawSection(name, d[name]);
  } catch (e) {
    for (const id of ["escrow", "purchases", "tickets"]) R.renderState(document, $(id), "error", "Could not load the sample data (demo-data.json).");
  }
} else {
  const liveStatus = (data, at, reused) => {
    const recordedSections = applyLive(data);
    setStatus("live", "Live from studionet · " + data.listings.length + " listings · read " + stamp(new Date(at).toISOString())
      + (reused ? " (reused for a quick reload)" : "")
      + (recordedSections ? " · " + recordedSections + " section" + (recordedSections === 1 ? "" : "s") + " shown from the recorded snapshot" : ""));
  };
  const hit = cached();
  if (hit) {
    liveStatus(hit.data, hit.at, true);
  } else {
    setStatus("", "Reading the contract on studionet…");
    try {
      const data = await readLive();
      const at = Date.now();
      liveStatus(data, at, false);
      if (data.complete) remember(data, at);
    } catch (e) {
      const why = String(e && e.message ? e.message : e).split("\n")[0].slice(0, 120);
      const shown = applyRecorded();
      setStatus("fail", "Live read unavailable (" + why + "). "
        + (shown ? "Showing the snapshot recorded " + stamp(SNAP().readAt) + ". " : "Showing the listings recorded at deployment. ")
        + "Reload to try again.");
      if (!LISTINGS.length) R.renderState(document, $("listings"), "error", "Could not read the listings. Reload to try again.");
    }
  }
}
