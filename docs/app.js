// Gen402 app (GitHub Pages).
//
//   No wallet     read-only: the market, escrow and activity are read from
//                 studionet with a throwaway in-memory account.
//   With a wallet (injected EIP-1193 provider, window.ethereum) the page can
//                 buy, reserve call tickets, ask for verification, request a
//                 refund, create and manage listings, and withdraw. Every
//                 write is simulated and fee-estimated first (chain.js).
//   Live read fails -> the recorded snapshot (recorded.json) is shown and
//                 labelled with its time.
//
// Everything a seller or a validator wrote is untrusted: this file and
// render.js build DOM with createElement + textContent only, attach handlers
// with addEventListener, and create links only for http(s) URLs.
import {
  MODELS, addressKey, connectWallet, ensureChain, gatewayUrlInput, isAddress, newTicketSecret, parseGen, plainError,
  readAccount, readMarket, sameAddress, sendWrite, stateFromLegacy, wei, windowSeconds, x402Preview,
} from "./chain.js";

const R = window.Gen402Render;
const $ = (id) => document.getElementById(id);
const CONTRACT = document.body.dataset.contract;
const SDK = "https://esm.sh/genlayer-js@2.2.0";
const EXPLORER = "https://explorer-studio.genlayer.com";
const REUSE_MS = 60000;
const CACHE_KEY = "gen402-market-v2:" + CONTRACT;
const MAX_RESERVE = 5;

let sdk = null;        // { createClient, createAccount, generatePrivateKey, studionet, wrapAddress }
let reader = null;     // read-only client
let wallet = null;     // { address, client }
let state = null;      // market state (chain.js shape)
let stateSource = "";  // "live" | "recorded"
let account = null;    // readAccount() result for the connected wallet
let recorded = null;   // recorded.json
let busy = false;      // one write at a time
const openForms = new Map(); // "<kind>:<listing id>" -> true

// ---------------------------------------------------------------- DOM helpers
function h(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}
function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
function button(label, className, onClick) {
  const b = h("button", className, label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}
function extLink(href, label) {
  const safe = R.safeHttpUrl(href);
  if (!safe) return h("span", "", label);
  const a = h("a", "", label);
  a.setAttribute("href", safe);
  a.setAttribute("target", "_blank");
  a.setAttribute("rel", "noopener noreferrer");
  return a;
}
function fact(dl, term, value) {
  dl.appendChild(h("dt", "", term));
  const dd = h("dd");
  if (value instanceof Node) dd.appendChild(value); else dd.textContent = String(value);
  dl.appendChild(dd);
}
function field(labelText, control, hint) {
  const wrap = h("div", "field");
  const label = h("label", "", labelText);
  control.id = control.id || "i" + Math.random().toString(36).slice(2, 9);
  label.setAttribute("for", control.id);
  wrap.appendChild(label);
  wrap.appendChild(control);
  if (hint) wrap.appendChild(h("small", "", hint));
  return wrap;
}
function input(attrs) {
  const node = document.createElement("input");
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}
const short = (hex) => R.shortHex(String(hex).startsWith("0x") ? hex : "0x" + hex, 6, 4);
const addressLink = (hex) => { const a = extLink(EXPLORER + "/address/0x" + addressKey(hex), short(hex)); a.className = "mono"; return a; };
const stamp = (iso) => String(iso || "").slice(0, 16).replace("T", " ") + " UTC";
const gen = (value) => R.genText(wei(value).toString());
const hostOf = (url) => { try { return new URL(url).host; } catch { return "link"; } };
const listingById = (id) => (state ? state.listings.find((l) => l.id === Number(id)) : null);
const windowText = (seconds) => {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n <= 0) return "—";
  if (n % 86400 === 0 && n >= 2 * 86400) return n / 86400 + " days";
  if (n === 3600) return "1 hour";
  return R.durationText(n);
};

// ------------------------------------------------------------------- status
function setStatus(kind, message) {
  $("status").className = "status" + (kind ? " " + kind : "");
  $("status-text").textContent = message;
}
function note(id, message) {
  const node = $(id);
  node.hidden = !message;
  node.textContent = message || "";
}

// --------------------------------------------------------------------- tabs
const TABS = ["market", "account", "sell", "activity", "how"];
function showTab(name, focus) {
  for (const tab of TABS) {
    const on = tab === name;
    const b = $("tab-" + tab);
    b.setAttribute("aria-selected", String(on));
    b.tabIndex = on ? 0 : -1;
    $("panel-" + tab).hidden = !on;
    if (on && focus) b.focus();
  }
  try { history.replaceState(null, "", "#" + name); } catch { /* not essential */ }
}
for (const tab of TABS) {
  $("tab-" + tab).addEventListener("click", () => showTab(tab));
  $("tab-" + tab).addEventListener("keydown", (e) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    showTab(TABS[(TABS.indexOf(tab) + step + TABS.length) % TABS.length], true);
  });
}

// ----------------------------------------------------------- transactions UI
const PHASE = {
  preparing: ["pill hold spin", "Preparing"],
  wallet: ["pill hold spin", "Confirm in wallet"],
  pending: ["pill hold spin", "Pending"],
  finalized: ["pill ok", "Finalized"],
  failed: ["pill bad", "Failed"],
};
function txCard(label) {
  const card = h("div", "tx");
  const title = h("b", "", label);
  const pill = h("span", "pill mute", "Starting");
  const message = h("p", "", "");
  const foot = h("div", "tx-foot");
  const linkSlot = h("span");
  const close = button("Dismiss", "ghost", () => card.remove());
  close.hidden = true;
  foot.appendChild(linkSlot);
  foot.appendChild(close);
  card.appendChild(title); card.appendChild(pill); card.appendChild(message); card.appendChild(foot);
  $("txs").appendChild(card);
  return {
    update(s) {
      const [cls, word] = PHASE[s.phase] || ["pill mute", "Unknown"];
      pill.className = cls;
      pill.textContent = word;
      message.textContent = s.message || "";
      card.className = "tx " + s.phase;
      if (s.hash && !linkSlot.firstChild) {
        const a = extLink(EXPLORER + "/tx/" + s.hash, "View " + R.shortHex(s.hash, 8, 6));
        a.className = "mono";
        linkSlot.appendChild(a);
      }
      const done = s.phase === "finalized" || s.phase === "failed";
      close.hidden = !done;
      if (s.phase === "finalized") setTimeout(() => card.remove(), 12000);
    },
  };
}
function setBusy(on) {
  busy = on;
  renderAll();
}
// One write at a time. Returns true when the transaction finalized successfully.
async function transact(label, functionName, args, value, after) {
  if (!wallet) { await connect(); if (!wallet) return false; }
  if (busy) return false;
  const card = txCard(label);
  setBusy(true);
  let ok = false;
  try {
    await ensureChain(window.ethereum, sdk.studionet);
    const result = await sendWrite(wallet.client, { address: CONTRACT, functionName, args, value: value || 0n }, card.update);
    ok = result.phase === "finalized";
    if (ok && after) { try { await after(); } catch { /* shown on the next refresh */ } }
  } catch (e) {
    card.update({ phase: "failed", message: plainError(e) });
  }
  setBusy(false);
  if (ok) await refresh({ force: true, quiet: true });
  return ok;
}

// ------------------------------------------------------- ticket secrets store
const secretsKey = () => "gen402-tickets:" + CONTRACT.toLowerCase() + ":" + (wallet ? addressKey(wallet.address) : "");
function loadSecrets() {
  try { const rows = JSON.parse(localStorage.getItem(secretsKey()) || "[]"); return Array.isArray(rows) ? rows : []; } catch { return []; }
}
function saveSecrets(rows) {
  try { localStorage.setItem(secretsKey(), JSON.stringify(rows.slice(-60))); return true; } catch { return false; }
}
// Give saved secrets their ticket ids (find_ticket is a view; no wallet prompt).
async function resolveTicketIds() {
  if (!wallet || !reader) return;
  const saved = loadSecrets();
  let changed = false;
  for (const row of saved.filter((r) => !r.ticket_id).slice(0, MAX_RESERVE)) {
    try {
      const id = Number(await reader.readContract({ address: CONTRACT, functionName: "find_ticket", args: [sdk.wrapAddress(wallet.address), row.commitment] }));
      if (Number.isInteger(id) && id > 0) { row.ticket_id = id; changed = true; }
    } catch { /* tried again on the next refresh */ }
  }
  if (changed) saveSecrets(saved);
}
async function copyText(text, node, done = "Copied") {
  const before = node.textContent;
  try { await navigator.clipboard.writeText(text); node.textContent = done; }
  catch { node.textContent = "Copy failed"; }
  setTimeout(() => { node.textContent = before; }, 1600);
}

// ------------------------------------------------------------------- actions
async function buy(listing, credits) {
  const price = wei(listing.price_wei);
  if (listing.model === 1) {
    const n = Number(credits);
    if (!Number.isInteger(n) || n < 1 || n > 1000) throw new Error("Enter how many calls to buy (1 to 1000).");
    return transact("Buy " + n + " call" + (n === 1 ? "" : "s") + " · " + listing.title, "buy_credits", [listing.id, n], price * BigInt(n));
  }
  return transact((listing.model === 2 ? "Buy 30 calls · " : "Buy access · ") + listing.title, "buy_access", [listing.id], price);
}
async function reserve(listing, count) {
  const n = Number(count);
  if (!Number.isInteger(n) || n < 1 || n > MAX_RESERVE) throw new Error("Reserve between 1 and " + MAX_RESERVE + " calls at a time.");
  const made = [];
  for (let i = 0; i < n; i++) made.push(await newTicketSecret());
  // Saved before sending: a finalized reservation must never lose its secret.
  const saved = loadSecrets();
  for (const m of made) saved.push({ listing_id: listing.id, secret: m.secret, commitment: m.commitment, ticket_id: null, at: Date.now() });
  if (!saveSecrets(saved)) throw new Error("This browser blocks site storage, so ticket secrets cannot be kept. Allow storage for this page and try again.");
  const ok = await transact("Reserve " + n + " call" + (n === 1 ? "" : "s") + " · " + listing.title, "reserve_calls",
    [listing.id, made.map((m) => m.commitment).join(",")], 0n, resolveTicketIds);
  if (!ok) {
    // Not finalized: drop the secrets that never became tickets.
    const drop = new Set(made.map((m) => m.commitment));
    saveSecrets(loadSecrets().filter((r) => !drop.has(r.commitment) || r.ticket_id));
    renderAccount();
  }
  return ok;
}
const verify = (listing) => transact("Verify source · " + listing.title, "verify_delivery", [listing.id], 0n);

// One-tap data fetch: the ticket secret never leaves this browser except as
// the header the gateway itself checks. The gateway consumes the ticket
// on-chain and only then releases the data, so this can take 1-3 minutes.
async function fetchData(listing, ticketId, secret, btn, out) {
  const base = listing.gateway_url.replace(/\/+$/, "");
  btn.disabled = true;
  const before = btn.textContent;
  btn.textContent = "Fetching… (1-3 min)";
  out.hidden = false;
  out.textContent = "Asking the gateway; it consumes ticket #" + ticketId + " on-chain before releasing data…";
  try {
    const r = await fetch(base + "/data/" + listing.id, {
      headers: { "X-Ticket": String(ticketId), "X-Ticket-Secret": secret },
    });
    const text = await r.text();
    let pretty = text;
    try { pretty = JSON.stringify(JSON.parse(text), null, 2); } catch { /* keep raw */ }
    const consumption = r.headers.get("X-Gen402-Consumption");
    out.textContent = "HTTP " + r.status + (consumption ? " · consumption tx " + consumption : "") + "\n" + pretty;
    if (r.ok) setTimeout(() => refresh(), 1500);
  } catch (e) {
    out.textContent = "Fetch failed: " + (e && e.message ? e.message : e) + " — the ticket is only burned if consumption finalized; check its state before retrying.";
  } finally {
    btn.disabled = false;
    btn.textContent = before;
  }
}
const refund = (listing) => transact("Refund · " + listing.title, "request_refund", [listing.id], 0n);
const release = (ticketId) => transact("Release ticket #" + ticketId, "release_ticket", [ticketId], 0n);
const withdraw = () => transact("Withdraw earnings", "withdraw", [], 0n);

function show402(listing) {
  $("console").hidden = false;
  $("out-label").textContent = "GET /data/" + listing.id + " · HTTP 402";
  $("out").textContent = JSON.stringify(x402Preview(listing, CONTRACT), null, 2);
  try { $("console").scrollIntoView({ block: "nearest" }); } catch { /* not essential */ }
}

// A small form inside a card: fields + submit, with its own error line.
function inlineForm(key, fields, submitLabel, onSubmit) {
  const form = h("form", "inline-form");
  form.noValidate = true;
  for (const f of fields) form.appendChild(f);
  const error = h("p", "form-error");
  error.setAttribute("role", "alert");
  const row = h("div", "acts");
  const submit = h("button", "small", submitLabel);
  submit.type = "submit";
  submit.disabled = busy;
  row.appendChild(submit);
  row.appendChild(button("Cancel", "ghost small", () => { openForms.delete(key); renderAll(); }));
  form.appendChild(error);
  form.appendChild(row);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    error.textContent = "";
    try {
      const ok = await onSubmit();
      if (ok) { openForms.delete(key); renderAll(); }
    } catch (err) { error.textContent = err && err.message ? err.message : String(err); }
  });
  return form;
}
function toggleForm(key) {
  if (openForms.has(key)) openForms.delete(key); else { openForms.clear(); openForms.set(key, true); }
  renderAll();
}

// -------------------------------------------------------------------- market
function listingCard(listing) {
  const card = h("article", "card app-card");
  const head = h("div", "head-row");
  head.appendChild(h("h3", "", listing.title));
  const verdict = R.normaliseVerdict(listing.verdict);
  if (verdict) head.appendChild(h("span", "stamp" + (verdict.cls ? " " + verdict.cls : ""), verdict.word));
  card.appendChild(head);

  const tags = h("div", "acts");
  tags.appendChild(h("span", "badge", MODELS[listing.model] || "unknown"));
  tags.appendChild(h("span", "price", R.priceText(listing)));
  card.appendChild(tags);
  card.appendChild(h("p", "desc", listing.description));

  const dl = h("dl", "facts");
  fact(dl, "Source", extLink(listing.data_url, hostOf(listing.data_url)));
  const gw = h("span");
  if (listing.gateway) gw.appendChild(addressLink(listing.gateway)); else gw.textContent = "not set";
  if (R.safeHttpUrl(listing.gateway_url)) { gw.appendChild(document.createTextNode(" · ")); gw.appendChild(extLink(listing.gateway_url, hostOf(listing.gateway_url))); }
  else if (state && state.perListing) gw.appendChild(document.createTextNode(" · no public URL yet"));
  fact(dl, "Gateway", gw);
  fact(dl, "Dispute window", windowText(listing.dispute_window));
  fact(dl, "Seller", addressLink(listing.seller));
  card.appendChild(dl);

  if (verdict) {
    card.appendChild(h("p", "verdict-note", "Validators: " + verdict.word.toLowerCase()
      + (verdict.confidence !== null ? " (" + verdict.confidence + "% confidence)" : "") + (verdict.reason ? ". " + verdict.reason : "")));
  } else {
    card.appendChild(h("p", "verdict-note", "Not verified yet. Anyone can ask validators to check this source."));
  }

  const mine = account && account.access.find((a) => a.listing_id === listing.id);
  if (mine) {
    const own = h("p", "card-hint");
    own.appendChild(h("span", "pill ok", mine.unlimited ? "You have access" : mine.calls_left + " call" + (mine.calls_left === 1 ? "" : "s") + " left"));
    card.appendChild(own);
  }

  const acts = h("div", "acts");
  const buyLabel = listing.model === 1 ? "Buy calls" : listing.model === 2 ? "Buy 30 calls" : "Buy access";
  const buyKey = "buy:" + listing.id;
  const buyBtn = button(buyLabel, "", () => {
    if (listing.model === 1) return toggleForm(buyKey);
    buy(listing).catch(() => {});
  });
  const verifyBtn = button("Verify source", "ghost", () => { verify(listing); });
  for (const b of [buyBtn, verifyBtn]) { b.disabled = !wallet || busy; if (!wallet) b.title = "Connect a wallet to use this."; }
  acts.appendChild(buyBtn);
  acts.appendChild(verifyBtn);
  acts.appendChild(button("See 402 response", "ghost", () => show402(listing)));
  card.appendChild(acts);

  if (openForms.has(buyKey) && listing.model === 1) {
    const qty = input({ inputmode: "numeric", value: "5", maxlength: "4" });
    const total = h("small", "", "");
    const price = wei(listing.price_wei);
    const sum = () => {
      const n = Number(qty.value);
      total.textContent = Number.isInteger(n) && n > 0
        ? "Total: " + gen(price * BigInt(Math.min(n, 1000))) + ", held in escrow for " + windowText(listing.dispute_window) + "." : "";
    };
    qty.addEventListener("input", sum);
    const f = field("Number of calls", qty);
    f.appendChild(total);
    sum();
    card.appendChild(inlineForm(buyKey, [f], "Pay", () => buy(listing, qty.value)));
  }
  card.appendChild(h("p", "card-hint", wallet ? "" : "Connect a wallet to buy or to request verification."));
  return card;
}
function renderMarket() {
  const box = $("listings");
  if (!state) return;
  clear(box);
  if (!state.listings.length) R.renderState(document, box, "empty", "No listings yet. Open “Sell data” to create the first one.");
  for (const listing of state.listings) box.appendChild(listingCard(listing));
  const cfg = state.config || {};
  const tag = stateSource === "recorded" ? " (recorded)" : "";
  R.renderStats(document, $("stats"), [
    { label: "Listings", value: String(cfg.listings ?? state.listings.length), hint: "open to any seller" + tag },
    { label: "Purchases", value: String(cfg.purchases ?? "—"), hint: "paid into escrow" + tag },
    { label: "Call tickets", value: String(cfg.tickets ?? "—"), hint: "issued to date" + tag },
    { label: "Held by the contract", value: gen(state.balance), hint: "escrow and unclaimed earnings" + tag },
  ]);
}

// ------------------------------------------------------------------- account
function moneyRow(cells) {
  const money = h("div", "money");
  for (const [label, value] of cells) { const d = h("div"); d.appendChild(h("span", "", label)); d.appendChild(h("b", "", value)); money.appendChild(d); }
  return money;
}
function accessCard(row) {
  const listing = listingById(row.listing_id);
  const card = h("article", "card app-card");
  const head = h("div", "head-row");
  head.appendChild(h("h3", "", listing ? listing.title : "Listing #" + row.listing_id));
  head.appendChild(h("span", "badge", MODELS[row.model] || "unknown"));
  card.appendChild(head);
  card.appendChild(moneyRow([["Calls left", row.unlimited ? "Unlimited" : String(row.calls_left)], ["Reserved", String(row.open_tickets)], ["Used", String(row.consumed)]]));

  const dl = h("dl", "facts");
  fact(dl, "Paid", gen(row.paid));
  if (wei(row.refunded) > 0n) fact(dl, "Refunded", gen(row.refunded));
  fact(dl, "Refundable now", gen(row.refundable));
  if (listing) {
    const gw = h("span");
    if (R.safeHttpUrl(listing.gateway_url)) gw.appendChild(extLink(listing.gateway_url, hostOf(listing.gateway_url)));
    else gw.textContent = "The seller has not published a gateway URL yet.";
    fact(dl, "Gateway", gw);
  }
  card.appendChild(dl);

  // Tickets: the contract's list (Milestone 2) merged with the secrets saved here.
  const saved = loadSecrets().filter((s) => Number(s.listing_id) === row.listing_id);
  const known = new Map(row.tickets.map((t) => [t.id, t]));
  const list = h("ul", "ticket-list");
  const shown = new Set();
  const addTicket = (id, chainTicket, secret) => {
    const li = h("li");
    li.appendChild(h("b", "", id ? "Ticket #" + id : "Ticket pending"));
    const word = chainTicket ? (chainTicket.state === "OPEN" && !chainTicket.usable ? "VOIDED" : chainTicket.state) : (id ? "OPEN" : "WAITING");
    li.appendChild(h("span", word === "OPEN" ? "pill ok" : word === "CONSUMED" ? "pill mute" : "pill hold", word));
    const open = word === "OPEN";
    if (secret && id && open) {
      const copySecret = button("Copy secret", "ghost", () => copyText(secret.secret, copySecret));
      li.appendChild(copySecret);
      if (listing && R.safeHttpUrl(listing.gateway_url)) {
        const out = h("pre", "ticket-data");
        out.hidden = true;
        const fetchBtn = button("Fetch data", "small", () => fetchData(listing, id, secret.secret, fetchBtn, out));
        fetchBtn.disabled = busy;
        li.appendChild(fetchBtn);
        const base = listing.gateway_url.replace(/\/+$/, "");
        const copyCurl = button("Copy request", "ghost", () => copyText(
          "curl -H 'X-Ticket: " + id + "' -H 'X-Ticket-Secret: " + secret.secret + "' '" + base + "/data/" + row.listing_id + "'", copyCurl));
        li.appendChild(copyCurl);
        li.appendChild(out);
      }
    } else if (id && open && !secret) {
      li.appendChild(h("span", "card-hint", "secret not in this browser"));
    }
    if (id && open) {
      const rel = button("Release", "ghost", () => { release(id); });
      rel.disabled = busy;
      li.appendChild(rel);
    }
    list.appendChild(li);
  };
  for (const s of saved) {
    const id = Number(s.ticket_id) || 0;
    if (id) shown.add(id);
    const chainTicket = id ? known.get(id) : null;
    if (chainTicket && chainTicket.state !== "OPEN") continue; // spent or released
    addTicket(id, chainTicket, s);
  }
  for (const t of row.tickets) if (!shown.has(t.id) && t.state === "OPEN") addTicket(t.id, t, null);
  if (list.firstChild) card.appendChild(list);

  const acts = h("div", "acts");
  const canReserve = Boolean(listing) && (row.unlimited || row.calls_left > 0);
  const reserveKey = "reserve:" + row.listing_id;
  const reserveBtn = button("Reserve calls", "small", () => toggleForm(reserveKey));
  reserveBtn.disabled = !canReserve || busy;
  const refundable = wei(row.refundable) > 0n;
  const refundBtn = button(refundable ? "Refund " + gen(row.refundable) : "Request refund", "ghost small", () => { if (listing) refund(listing); });
  refundBtn.disabled = !refundable || busy || !listing;
  acts.appendChild(reserveBtn);
  acts.appendChild(refundBtn);
  card.appendChild(acts);
  if (openForms.has(reserveKey) && canReserve) {
    const max = row.unlimited ? MAX_RESERVE : Math.min(MAX_RESERVE, row.calls_left);
    const qty = input({ inputmode: "numeric", value: "1", maxlength: "1" });
    card.appendChild(inlineForm(reserveKey, [field("Calls to reserve (1 to " + max + ")", qty,
      "Each reserved call becomes one ticket with its own secret, created here in your browser.")], "Reserve", () => {
      if (Number(qty.value) > max) throw new Error("You can reserve at most " + max + " right now.");
      return reserve(listing, qty.value);
    }));
  }
  card.appendChild(h("p", "card-hint", refundable ? "" : "Refunds open when validators record a mismatch or an unreachable source for this listing."));
  return card;
}
function renderAccount() {
  $("account-gate").hidden = Boolean(wallet);
  $("account-body").hidden = !wallet;
  if (!wallet) return;
  const box = $("access");
  if (!account) return R.renderState(document, box, "loading", "Reading your purchases…");
  clear(box);
  if (!account.access.length) return R.renderState(document, box, "empty", "Nothing bought with this account yet. Pick a listing in the market to start.");
  for (const row of account.access) box.appendChild(accessCard(row));
}

// ---------------------------------------------------------------------- sell
function sellerEscrowCard() {
  const card = $("seller-escrow");
  clear(card);
  const e = account && account.escrow;
  if (!e) { card.appendChild(h("p", "desc", "No sales yet. Earnings appear here once someone buys from one of your listings.")); return; }
  const ready = wei(e.withdrawable_now) + wei(e.available);
  card.appendChild(moneyRow([["Ready", gen(ready)], ["In window", gen(e.inside_window)], ["Frozen", gen(e.frozen_by_verdict)]]));
  if (Number(e.next_release_at) > 0) card.appendChild(h("p", "card-hint", "Next release: " + R.timeText(e.next_release_at) + ", or sooner if validators confirm the source."));
  if (wei(e.frozen_by_verdict) > 0n) card.appendChild(h("p", "card-hint", "Frozen amounts belong to listings with a failed verification and stay available for buyer refunds."));
  const acts = h("div", "acts");
  const w = button(ready > 0n ? "Withdraw " + gen(ready) : "Nothing to withdraw yet", "", () => { withdraw(); });
  w.disabled = ready <= 0n || busy;
  acts.appendChild(w);
  card.appendChild(acts);
  card.appendChild(h("p", "card-hint", ""));
}
function myListingCard(listing) {
  const card = h("article", "card app-card");
  card.appendChild(h("h3", "", "#" + listing.id + " " + listing.title));
  const dl = h("dl", "facts");
  fact(dl, "Price", R.priceText(listing));
  fact(dl, "Gateway", listing.gateway ? addressLink(listing.gateway) : "not set");
  fact(dl, "Gateway URL", R.safeHttpUrl(listing.gateway_url) ? extLink(listing.gateway_url, listing.gateway_url) : "not published");
  fact(dl, "Dispute window", windowText(listing.dispute_window));
  card.appendChild(dl);
  const acts = h("div", "acts");
  const gKey = "gateway:" + listing.id;
  const wKey = "window:" + listing.id;
  const gBtn = button("Change gateway", "ghost small", () => toggleForm(gKey));
  const wBtn = button("Change window", "ghost small", () => toggleForm(wKey));
  for (const b of [gBtn, wBtn]) b.disabled = busy || !state.perListing;
  acts.appendChild(gBtn); acts.appendChild(wBtn);
  card.appendChild(acts);
  if (openForms.has(gKey) && state.perListing) {
    const acct = input({ value: "0x" + listing.gateway, spellcheck: "false", autocomplete: "off" });
    const url = input({ value: listing.gateway_url || "", type: "url", inputmode: "url", placeholder: "https://gateway.example.org", autocomplete: "off" });
    card.appendChild(inlineForm(gKey, [
      field("Gateway account", acct, "Changing the account restarts the dispute window for payments still in escrow on this listing. Open tickets stay valid and move to the new gateway."),
      field("Gateway URL (optional)", url, "Changing only the URL restarts nothing."),
    ], "Update gateway", () => {
      if (!isAddress(acct.value)) throw new Error("Enter the gateway account as 0x followed by 40 hex characters.");
      const cleanUrl = gatewayUrlInput(url.value);
      if (sameAddress(acct.value, listing.gateway) && cleanUrl === (listing.gateway_url || "")) throw new Error("Nothing changed.");
      return transact("Update gateway · " + listing.title, "set_listing_gateway", [listing.id, sdk.wrapAddress(acct.value.trim()), cleanUrl], 0n);
    }));
  }
  if (openForms.has(wKey) && state.perListing) {
    const days = listing.dispute_window % 86400 === 0;
    const amount = input({ inputmode: "numeric", value: String(days ? listing.dispute_window / 86400 : Math.round(listing.dispute_window / 3600)) });
    const unit = document.createElement("select");
    for (const u of ["hours", "days"]) { const o = h("option", "", u); o.value = u; unit.appendChild(o); }
    unit.value = days ? "days" : "hours";
    unit.setAttribute("aria-label", "Unit");
    amount.setAttribute("aria-label", "New dispute window");
    const row = h("div", "field-row");
    row.appendChild(amount); row.appendChild(unit);
    const f = h("div", "field");
    f.appendChild(h("span", "label", "New dispute window"));
    f.appendChild(row);
    f.appendChild(h("small", "", "Applies to purchases made from now on. Payments already in escrow keep the window they were bought under."));
    card.appendChild(inlineForm(wKey, [f], "Update window", () => {
      const seconds = windowSeconds(amount.value, unit.value);
      if (seconds === listing.dispute_window) throw new Error("Nothing changed.");
      return transact("Update window · " + listing.title, "set_listing_window", [listing.id, seconds], 0n);
    }));
  }
  card.appendChild(h("p", "card-hint", state.perListing ? "" : "This contract release has one gateway for all listings, so listing settings cannot be changed here."));
  return card;
}
function renderSell() {
  $("sell-gate").hidden = Boolean(wallet);
  $("sell-body").hidden = !wallet;
  if (!wallet || !state) return;
  sellerEscrowCard();
  const box = $("my-listings");
  clear(box);
  const mine = state.listings.filter((l) => sameAddress(l.seller, wallet.address));
  if (!mine.length) R.renderState(document, box, "empty", "You have no listings yet.");
  for (const listing of mine) box.appendChild(myListingCard(listing));
  const canCreate = state.perListing;
  note("sell-note", canCreate ? "" : "Creating a listing with its own gateway and dispute window needs the Milestone 2 contract. The contract shown on this page is the earlier release, so this form is switched off.");
  for (const node of $("create-form").querySelectorAll("input, select, textarea, button")) node.disabled = !canCreate || busy;
}
$("f-gateway-me").addEventListener("click", () => { if (wallet) $("f-gateway").value = wallet.address; });
$("create-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const error = $("create-error");
  error.textContent = "";
  try {
    const title = $("f-title").value.trim();
    const description = $("f-desc").value.trim();
    const url = $("f-url").value.trim();
    if (title.length < 3 || title.length > 80) throw new Error("Give the listing a title of 3 to 80 characters.");
    if (description.length < 10 || description.length > 400) throw new Error("Describe the data in 10 to 400 characters.");
    if (!R.safeHttpUrl(url)) throw new Error("The source URL must start with https:// or http://.");
    const price = parseGen($("f-price").value);
    if (!isAddress($("f-gateway").value)) throw new Error("Enter the gateway account as 0x followed by 40 hex characters.");
    const gatewayUrl = gatewayUrlInput($("f-gateway-url").value);
    const seconds = windowSeconds($("f-window").value, $("f-window-unit").value);
    const ok = await transact("Create listing · " + title, "create_listing",
      [title, description, url, Number($("f-model").value), price, sdk.wrapAddress($("f-gateway").value.trim()), gatewayUrl, seconds], 0n);
    if (ok) { for (const id of ["f-title", "f-desc", "f-url", "f-price", "f-gateway-url"]) $(id).value = ""; }
  } catch (err) { error.textContent = err && err.message ? err.message : String(err); }
});

// ------------------------------------------------------------------ activity
function renderActivityPanel() {
  if (!state) return;
  const titles = Object.fromEntries(state.listings.map((l) => [l.id, l.title]));
  R.renderEscrow(document, $("escrow"), state.sellers);
  R.renderPurchases(document, $("purchases"), state.purchases.slice(0, 6), titles);
  R.renderTickets(document, $("tickets"), state.tickets.slice(0, 6), titles);
  const fromSnapshot = stateSource === "recorded" ? "everything here" : state.recordedSections.filter((s) => s !== "verdicts").join(", ");
  note("src-activity", fromSnapshot && recorded && recorded.snapshot
    ? "Shown from the snapshot recorded " + stamp(recorded.snapshot.readAt) + ", not a live read: " + fromSnapshot + "." : "");
}
function renderRecordedBlock() {
  // The recorded live check belongs to the contract it was run against.
  const same = Boolean(recorded) && sameAddress(recorded.contract, CONTRACT) && Array.isArray(recorded.checks) && recorded.checks.length > 0;
  $("recorded-block").hidden = !same;
  if (!same) return;
  R.renderActivity(document, $("activity"), recorded.activity, 6);
  R.renderChecks(document, $("checks"), recorded.checks, 6);
  const passed = recorded.checks.filter((c) => c.pass === true).length;
  $("checks-note").textContent = passed + " of " + recorded.checks.length + " checks pass";
  const onTest = typeof recorded.testInstance === "string" && /^0x[0-9a-fA-F]{40}$/.test(recorded.testInstance);
  $("recorded-note").textContent = "A scripted end-to-end run with test accounts"
    + (recorded.liveCheckStartedAt ? ", started " + stamp(recorded.liveCheckStartedAt) : "")
    + (onTest ? ". Rows marked \"Test instance\" ran against a second copy of this contract (" + recorded.testInstance + "), so that scripted listings stay off the marketplace; the other rows ran against this contract"
      : ", against this contract")
    + ". It is a record of that run, not live data.";
}

function renderWallet() {
  const b = $("wallet-btn");
  b.textContent = wallet ? short(wallet.address) : "Connect wallet";
  b.className = "wallet" + (wallet ? " on" : "");
  b.title = wallet ? "Connected: " + wallet.address : "";
}
function renderAll() {
  renderWallet();
  renderMarket();
  renderAccount();
  renderSell();
  renderActivityPanel();
}

// ---------------------------------------------------------------- chain I/O
function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(what + " timed out")), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
function hexToBytes(hex) {
  const body = String(hex).replace(/^0x/i, "");
  const bytes = new Uint8Array(body.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(body.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}
async function loadSdk() {
  if (sdk) return sdk;
  const [main, chains, types] = await withTimeout(
    Promise.all([import(SDK), import(SDK + "/chains"), import(SDK + "/types").catch(() => ({}))]), 30000, "Loading the GenLayer client");
  // Address arguments go in as CalldataAddress (20 raw bytes); a plain string
  // would reach the contract as text.
  const wrapAddress = types.CalldataAddress ? (hex) => new types.CalldataAddress(hexToBytes(hex)) : (hex) => hex;
  sdk = { createClient: main.createClient, createAccount: main.createAccount, generatePrivateKey: main.generatePrivateKey, studionet: chains.studionet, wrapAddress };
  reader = sdk.createClient({ chain: sdk.studionet, account: sdk.createAccount(sdk.generatePrivateKey()) });
  return sdk;
}
const read = (functionName, args = []) => reader.readContract({ address: CONTRACT, functionName, args });

function cached() {
  try {
    const entry = JSON.parse(sessionStorage.getItem(CACHE_KEY) || "null");
    if (entry && entry.state && Date.now() - Number(entry.at) < REUSE_MS) return entry;
  } catch { /* no storage: read again */ }
  return null;
}
function remember(value, at) {
  try { sessionStorage.setItem(CACHE_KEY, JSON.stringify({ at, state: value })); } catch { /* not essential */ }
}
function describeVersion() {
  const v2 = state.perListing;
  $("foot-version").textContent = v2 ? "Milestone 2: per-listing gateway and dispute window" : "Earlier release: one gateway and one dispute window for all listings";
  note("version-note", v2 ? "" : "This contract is the earlier release: every listing shares one gateway and one dispute window. Buying, tickets, verification, refunds and withdrawals work here. Creating listings with their own gateway and window needs the Milestone 2 contract, which is not deployed yet.");
}
async function refreshAccount() {
  if (!wallet || !state) { account = null; return; }
  try {
    await loadSdk();
    account = await readAccount(read, state, wallet.address, sdk.wrapAddress);
    await resolveTicketIds();
  } catch (e) {
    account = { account: addressKey(wallet.address), access: [], selling: [], serving: [], escrow: null };
    note("wallet-note", "Your purchases could not be read just now. " + plainError(e) + " Use Refresh to try again.");
  }
}
let refreshing = false;
async function refresh({ force = false, quiet = false } = {}) {
  if (refreshing) return;
  refreshing = true;
  $("refresh").hidden = true;
  try {
    const hit = force ? null : cached();
    if (hit) {
      state = hit.state; stateSource = "live";
      setStatus("live", "Live from studionet · read " + stamp(new Date(hit.at).toISOString()) + " (reused for a quick reload)");
    } else {
      if (!quiet) setStatus("", "Reading the contract on studionet…");
      await loadSdk();
      const next = await readMarket(read, { wrapAddress: sdk.wrapAddress, fallback: recorded && recorded.snapshot });
      const at = Date.now();
      state = next; stateSource = "live";
      if (!next.recordedSections.length) remember(next, at);
      setStatus("live", "Live from studionet · " + next.listings.length + " listing" + (next.listings.length === 1 ? "" : "s") + " · read " + stamp(new Date(at).toISOString()));
    }
    note("src-market", state.recordedSections.includes("verdicts") && recorded && recorded.snapshot
      ? "Verdicts are shown from the snapshot recorded " + stamp(recorded.snapshot.readAt) + "; listings and totals are live." : "");
  } catch (e) {
    const why = plainError(e);
    const snap = recorded && recorded.snapshot;
    if (!state && snap) {
      state = stateFromLegacy(snap, null); stateSource = "recorded";
      note("src-market", "Recorded snapshot from " + stamp(snap.readAt) + ", not a live read. Balances, verdicts and tickets may have changed since.");
      setStatus("fail", "Live read unavailable. Showing the snapshot recorded " + stamp(snap.readAt) + ". " + why);
    } else if (state) {
      setStatus("fail", "The latest read failed, so the page shows the previous one. " + why);
    } else {
      setStatus("fail", "The contract could not be read. " + why);
      R.renderState(document, $("listings"), "error", "The listings could not be read. Use Refresh to try again.");
    }
  }
  $("refresh").hidden = false;
  if (state) { describeVersion(); await refreshAccount(); }
  refreshing = false;
  renderAll();
}

// -------------------------------------------------------------------- wallet
async function connect() {
  note("wallet-note", "");
  if (wallet) { showTab("account"); return; }
  if (!window.ethereum) {
    note("wallet-note", "No wallet was found in this browser. Install a wallet such as MetaMask, or open this page inside your wallet's browser. You can keep browsing without one.");
    return;
  }
  const b = $("wallet-btn");
  b.disabled = true;
  b.textContent = "Connecting…";
  try {
    await loadSdk();
    const address = await connectWallet(window.ethereum, sdk.studionet);
    wallet = { address, client: sdk.createClient({ chain: sdk.studionet, account: address, provider: window.ethereum }) };
    account = null;
    renderAll();
    await refreshAccount();
  } catch (e) {
    wallet = null;
    note("wallet-note", plainError(e));
  }
  b.disabled = false;
  renderAll();
}
function disconnect(message) {
  wallet = null; account = null; openForms.clear();
  note("wallet-note", message || "");
  renderAll();
}
$("wallet-btn").addEventListener("click", connect);
for (const b of document.querySelectorAll("[data-connect]")) b.addEventListener("click", connect);
$("refresh").addEventListener("click", () => refresh({ force: true }));
$("copy-contract").addEventListener("click", () => copyText(CONTRACT, $("copy-contract")));
if (window.ethereum && typeof window.ethereum.on === "function") {
  window.ethereum.on("accountsChanged", (accounts) => {
    if (!wallet) return;
    const next = Array.isArray(accounts) ? accounts[0] : null;
    if (!isAddress(next)) return disconnect("The wallet was disconnected.");
    if (sameAddress(next, wallet.address)) return;
    wallet = { address: next, client: sdk.createClient({ chain: sdk.studionet, account: next, provider: window.ethereum }) };
    account = null; openForms.clear();
    renderAll();
    refreshAccount().then(renderAll);
  });
  window.ethereum.on("chainChanged", (chainId) => {
    if (!wallet) return;
    note("wallet-note", Number(chainId) === sdk.studionet.id ? "" : "Your wallet moved to another network. The next action will ask to switch back to GenLayer studionet.");
  });
}

// --------------------------------------------------------------- page start
const startTab = location.hash.slice(1);
if (TABS.includes(startTab)) showTab(startTab);
R.renderState(document, $("listings"), "loading", "Loading listings…");
renderWallet();
try {
  const r = await fetch("recorded.json", { cache: "no-store" });
  if (!r.ok) throw new Error("HTTP " + r.status);
  recorded = await r.json();
} catch { recorded = null; }
renderRecordedBlock();
await refresh();
