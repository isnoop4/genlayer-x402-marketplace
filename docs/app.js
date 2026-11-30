// Gen402 project page (GitHub Pages). Reads the live studionet contract with
// a throwaway in-memory account (no wallet, read-only) and hands every piece
// of chain text to Gen402Render (render.js), which uses textContent only.
//
//   default   live read from studionet; recorded listings if the read fails
//   ?demo=1   no network read at all: sample data from demo-data.json
//             (clearly labelled on the page; for offline previews)
const R = window.Gen402Render;
const $ = (id) => document.getElementById(id);
const CONTRACT = document.body.dataset.contract;
const DEMO = new URLSearchParams(location.search).get("demo") === "1";
const MODEL = ["paywall", "metered", "subscription"];
// Studio answers at most 30 requests a minute, so one page load stays well
// under that: 3 + verdicts + escrow + tickets + purchases <= 20 reads.
const MAX_VERDICTS = 5, MAX_SELLERS = 2, MAX_TICKETS = 4, MAX_PURCHASES = 4;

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
  $("console").scrollIntoView({ block: "nearest", behavior: "smooth" });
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

// ---- one data shape for the live read and the sample data ----
// { config, contract_balance, listings, verdicts:{id:verdict}, escrow:[{seller,escrow}], purchases, tickets }
function apply(data) {
  const cfg = data.config || {};
  LISTINGS = (data.listings || []).map((l) => ({ ...l, verdict: (data.verdicts || {})[String(l.id)] || null }));
  drawListings();
  R.renderStats(document, $("stats"), [
    { label: "Listings", value: String(cfg.listings ?? LISTINGS.length), hint: "across three pricing models" },
    { label: "Purchases", value: String(cfg.purchases ?? "—"), hint: "recorded on-chain" },
    { label: "Call tickets", value: String(cfg.tickets ?? "—"), hint: "issued to date" },
    { label: "Held by the contract", value: R.genText(data.contract_balance), hint: "escrow and unclaimed balances" },
    { label: "Dispute window", value: R.durationText(cfg.dispute_window_seconds), hint: "before sellers can withdraw" },
  ]);
  R.renderEscrow(document, $("escrow"), data.escrow);
  R.renderPurchases(document, $("purchases"), latest(data.purchases, MAX_PURCHASES), titles());
  R.renderTickets(document, $("tickets"), latest(data.tickets, MAX_TICKETS), titles());
}
function sectionsUnavailable(message) {
  for (const id of ["escrow", "purchases", "tickets"]) R.renderState(document, $(id), "error", message);
  R.renderStats(document, $("stats"), [
    { label: "Listings", value: String(LISTINGS.length), hint: "recorded" },
    { label: "Purchases", value: "—", hint: "live read failed" },
    { label: "Call tickets", value: "—", hint: "live read failed" },
    { label: "Held by the contract", value: "—", hint: "live read failed" },
    { label: "Dispute window", value: R.durationText(RECORDED && RECORDED.disputeWindowSeconds), hint: "recorded at deploy" },
  ]);
}

// ---- live read (read-only, throwaway account, no wallet) ----
function hexToBytes(hex) {
  const body = String(hex).replace(/^0x/i, "");
  const bytes = new Uint8Array(body.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(body.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}
const lastIds = (count, max) => {
  const n = Number(count);
  if (!Number.isInteger(n) || n < 1) return [];
  const ids = [];
  for (let id = n; id >= 1 && ids.length < max; id--) ids.push(id);
  return ids;
};
async function readLive() {
  const { createClient, createAccount, generatePrivateKey } = await import("https://esm.sh/genlayer-js@2.2.0");
  const { studionet } = await import("https://esm.sh/genlayer-js@2.2.0/chains");
  const client = createClient({ chain: studionet, account: createAccount(generatePrivateKey()) });
  const read = (functionName, args = []) => client.readContract({ address: CONTRACT, functionName, args });
  const json = async (functionName, args) => { const raw = await read(functionName, args); return raw ? JSON.parse(raw) : null; };

  const listings = await json("list_listings");
  if (!Array.isArray(listings) || listings.length === 0) throw new Error("no listings returned");
  const data = { listings, verdicts: {}, escrow: [], purchases: [], tickets: [], config: {}, contract_balance: null };
  data.config = (await json("get_config")) || {};
  data.contract_balance = String(await read("contract_balance"));
  for (const l of listings.slice(0, MAX_VERDICTS)) {
    try { data.verdicts[String(l.id)] = await json("get_verdict", [l.id]); } catch { /* shown as "no verdict yet" */ }
  }
  // Address arguments go in as CalldataAddress (20 raw bytes), as in the repo's scripts.
  let wrap = (hex) => hex;
  try {
    const { CalldataAddress } = await import("https://esm.sh/genlayer-js@2.2.0/types");
    wrap = (hex) => new CalldataAddress(hexToBytes(hex));
  } catch { /* fall back to the hex string */ }
  const sellers = [...new Set(listings.map((l) => String(l.seller || "")).filter((s) => /^[0-9a-fA-F]{40}$/.test(s)))];
  for (const seller of sellers.slice(0, MAX_SELLERS)) {
    try { data.escrow.push({ seller, escrow: await json("seller_escrow", [wrap("0x" + seller)]) }); } catch { /* left out */ }
  }
  for (const id of lastIds(data.config.tickets, MAX_TICKETS)) {
    try { const t = await json("get_ticket", [id]); if (t) data.tickets.push(t); } catch { /* left out */ }
  }
  for (const id of lastIds(data.config.purchases, MAX_PURCHASES)) {
    try { const p = await json("get_purchase", [id]); if (p) data.purchases.push(p); } catch { /* left out */ }
  }
  return data;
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
  LISTINGS = (RECORDED.listings || []).map((l) => ({ ...l, verdict: null }));
  drawListings();
  R.renderActivity(document, $("activity"), RECORDED.activity, 8);
  R.renderChecks(document, $("checks"), RECORDED.checks, 6);
  const passed = (RECORDED.checks || []).filter((c) => c.pass === true).length;
  $("checks-note").textContent = (RECORDED.checks || []).length
    ? passed + " of " + RECORDED.checks.length + " recorded checks pass"
      + (RECORDED.liveCheckStartedAt ? " · run started " + String(RECORDED.liveCheckStartedAt).slice(0, 16).replace("T", " ") + " UTC" : "")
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
    apply(await r.json());
  } catch (e) {
    sectionsUnavailable("Could not load the sample data (demo-data.json).");
  }
} else {
  setStatus("", "Reading the contract on studionet…");
  try {
    const data = await readLive();
    apply(data);
    setStatus("live", "Live from studionet · " + data.listings.length + " listings · read "
      + new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC");
  } catch (e) {
    const why = String(e && e.message ? e.message : e).split("\n")[0].slice(0, 120);
    setStatus("fail", "Live read unavailable (" + why + "). Showing the listings recorded at deployment. Reload to try again.");
    if (!LISTINGS.length) R.renderState(document, $("listings"), "error", "Could not read the listings. Reload to try again.");
    sectionsUnavailable("This section could not be read from studionet. Reload to try again.");
  }
}
