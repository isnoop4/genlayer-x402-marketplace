// Gen402 app: everything that talks to the contract, kept apart from the DOM
// so it can be tested with a fake chain (tests/chain.test.mjs).
//
// The page works against two contract generations:
//   milestone-2  per-listing gateway and dispute window; three batch views
//                (market_snapshot, recent_activity, account_overview) answer
//                a whole page in three reads.
//   milestone-1  one global gateway and window; read call by call through
//                live.js. Listing and gateway management is not available.
// Both are turned into one state shape here, so the page has one code path.
import { readContractState } from "./live.js";

export const STUDIONET_CHAIN_ID = 61999;
export const WINDOW_MIN = 3600;
export const WINDOW_MAX = 30 * 86400;
export const WINDOW_UNITS = { hours: 3600, days: 86400 };
export const MODELS = ["paywall", "metered", "subscription"];
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX40_RE = /^[0-9a-f]{40}$/;
const ACCOUNT_LISTING_LIMIT = 6; // milestone-1 only: one read per listing

export const isAddress = (value) => typeof value === "string" && ADDRESS_RE.test(value.trim());
// "0xAbC…" or "abc…" -> 40 lower-case hex; "" if it is not an address.
export function addressKey(value) {
  const clean = String(value === null || value === undefined ? "" : value).trim().replace(/^0x/i, "").toLowerCase();
  return HEX40_RE.test(clean) ? clean : "";
}
export const sameAddress = (a, b) => addressKey(a) !== "" && addressKey(a) === addressKey(b);

// Decimal GEN text ("1", "0.25") -> wei as BigInt. Throws a plain message.
export function parseGen(text) {
  const clean = String(text === null || text === undefined ? "" : text).trim();
  if (!/^\d{1,12}(\.\d{1,18})?$/.test(clean)) throw new Error("Enter an amount in GEN, for example 0.5 (up to 18 decimals).");
  const [whole, fraction = ""] = clean.split(".");
  const wei = BigInt(whole) * 10n ** 18n + BigInt((fraction + "0".repeat(18)).slice(0, 18));
  if (wei <= 0n) throw new Error("The amount must be greater than zero.");
  return wei;
}
// Any wei value the contract returned (string, number, bigint) -> BigInt, 0n if unreadable.
export function wei(value) {
  try {
    if (typeof value === "bigint") return value;
    if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? BigInt(Math.trunc(value)) : 0n;
    const clean = String(value).trim();
    return /^\d+$/.test(clean) ? BigInt(clean) : 0n;
  } catch { return 0n; }
}
export function windowSeconds(amount, unit) {
  const size = WINDOW_UNITS[unit];
  const count = Number(String(amount).trim());
  if (!size || !Number.isInteger(count) || count < 1) throw new Error("Enter the dispute window as a whole number of hours or days.");
  const seconds = count * size;
  if (seconds < WINDOW_MIN || seconds > WINDOW_MAX) throw new Error("The dispute window must be between 1 hour and 30 days.");
  return seconds;
}
// "" is allowed (no public URL yet); otherwise http(s) with no spaces.
export function gatewayUrlInput(text) {
  const clean = String(text === null || text === undefined ? "" : text).trim();
  if (clean === "") return "";
  let url;
  try { url = new URL(clean); } catch { throw new Error("The gateway URL must start with https:// or http://."); }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || /[\s<>"'`]/.test(clean) || clean.length > 200) {
    throw new Error("The gateway URL must be a plain http(s) address of at most 200 characters.");
  }
  return clean;
}

// A wallet / RPC / contract error as one plain sentence.
export function plainError(error) {
  const code = error && typeof error === "object" ? error.code : undefined;
  const raw = String(error && typeof error === "object" && error.message ? error.message : error === undefined || error === null ? "" : error);
  if (code === 4001 || /user (rejected|denied)|rejected the request/i.test(raw)) return "You declined the request in your wallet. Nothing was sent.";
  if (code === -32002) return "Your wallet already has a request open. Open the wallet and answer it first.";
  if (/rate limit|429|too many requests/i.test(raw)) return "The network is rate-limiting requests right now. Wait a minute, then try again.";
  if (/insufficient (funds|balance)|exceeds (the )?balance/i.test(raw)) return "This account does not hold enough GEN for the payment plus the network fee.";
  if (/failed to fetch|networkerror|load failed|timed out/i.test(raw)) return "The network could not be reached. Check your connection and try again.";
  const contractSays = raw.match(/UserError\(message='([^']{1,200})'\)/) || raw.match(/(?:reverted|execution failed)[^:]*:\s*([^\n]{1,200})/i);
  if (contractSays) return "The contract refused this: " + contractSays[1].trim().replace(/\.$/, "") + ".";
  const first = raw.replace(/[^\x20-\x7e]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 180);
  return first ? "The request failed: " + first : "The request failed for an unknown reason.";
}

// ---- ticket secrets (made and kept in the browser) ----
const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
export async function newTicketSecret(cryptoImpl = globalThis.crypto) {
  const bytes = cryptoImpl.getRandomValues(new Uint8Array(32));
  const digest = new Uint8Array(await cryptoImpl.subtle.digest("SHA-256", bytes));
  return { secret: "0x" + toHex(bytes), commitment: toHex(digest) };
}

// ---- state shape shared by both contract generations ----
function listingOf(raw, verdict, defaults) {
  const l = raw && typeof raw === "object" ? raw : {};
  const window = Number(l.dispute_window ?? defaults.window);
  return {
    id: Number(l.id),
    seller: addressKey(l.seller),
    title: String(l.title ?? ""),
    description: String(l.description ?? ""),
    data_url: String(l.data_url ?? ""),
    model: Number(l.model),
    price_wei: wei(l.price_wei).toString(),
    gateway: addressKey(l.gateway ?? defaults.gateway),
    gateway_url: typeof l.gateway_url === "string" ? l.gateway_url : "",
    dispute_window: Number.isFinite(window) && window > 0 ? window : null,
    gateway_changed_at: Number(l.gateway_changed_at) || 0,
    verdict: verdict && typeof verdict === "object" ? verdict : null,
  };
}
const rows = (value) => (Array.isArray(value) ? value.filter((row) => row && typeof row === "object") : []);

export function stateFromSnapshot(market, activity) {
  const config = market && market.config && typeof market.config === "object" ? market.config : {};
  const listings = rows(market && market.listings).map((l) => listingOf(l, l.verdict, { gateway: "", window: null }));
  return {
    version: String(config.version || "milestone-2"), perListing: true, config,
    listings, balance: wei(market && market.contract_balance).toString(),
    sellers: rows(market && market.sellers),
    purchases: rows(activity && activity.purchases), tickets: rows(activity && activity.tickets),
    recordedSections: [],
  };
}
// The milestone-1 read (live.js) or the recorded snapshot, in the same shape.
export function stateFromLegacy(data, fallback) {
  const config = (data && data.config) || {};
  const pick = (name) => {
    const section = data && data[name];
    if (section && section.ok === true) return { rows: section.data, recorded: false };
    if (Array.isArray(section) || (name === "verdicts" && section && typeof section === "object" && section.ok === undefined)) return { rows: section, recorded: false };
    return { rows: fallback ? fallback[name] : null, recorded: true };
  };
  const verdicts = pick("verdicts");
  const defaults = { gateway: config.gateway, window: config.dispute_window_seconds };
  const sections = { escrow: pick("escrow"), purchases: pick("purchases"), tickets: pick("tickets") };
  return {
    version: String(config.version || "milestone-1"), perListing: config.version === "milestone-2", config,
    listings: rows(data && data.listings).map((l) => listingOf(l, (verdicts.rows || {})[String(l.id)], defaults)),
    balance: wei(data && data.contract_balance).toString(),
    sellers: rows(sections.escrow.rows), purchases: rows(sections.purchases.rows), tickets: rows(sections.tickets.rows),
    recordedSections: [["verdicts", verdicts], ...Object.entries(sections)].filter(([, s]) => s.recorded).map(([name]) => name),
  };
}

const parse = (raw) => (raw ? JSON.parse(raw) : null);

// read(functionName, args) -> raw contract answer.
export async function readMarket(read, options = {}) {
  const config = parse(await read("get_config", [])) || {};
  if (config.version === "milestone-2") {
    const market = parse(await read("market_snapshot", []));
    if (!market || !Array.isArray(market.listings)) throw new Error("the contract returned no market snapshot");
    let activity = null;
    try { activity = parse(await read("recent_activity", [8])); } catch { /* shown as empty */ }
    return stateFromSnapshot(market, activity);
  }
  const legacy = await readContractState(read, options);
  return stateFromLegacy(legacy, options.fallback || null);
}

const accessRow = (listingId, rec, refundable, tickets) => ({
  listing_id: Number(listingId),
  model: Number(rec.model),
  unlimited: rec.unlimited === true,
  calls_left: Number(rec.calls_left) || 0,
  open_tickets: Number(rec.open_tickets) || 0,
  consumed: Number(rec.consumed) || 0,
  paid: wei(rec.paid).toString(),
  refunded: wei(rec.refunded).toString(),
  refundable: wei(refundable).toString(),
  tickets: rows(tickets).map((t) => ({ id: Number(t.id), state: String(t.state || ""), usable: t.usable === true, metered: t.metered === true })),
});

// What one account holds: purchases, listings it sells or serves, escrow.
export async function readAccount(read, state, account, wrapAddress = (hex) => hex) {
  const key = addressKey(account);
  if (!key) throw new Error("not an address");
  const address = wrapAddress("0x" + key);
  if (state.perListing) {
    const o = parse(await read("account_overview", [address])) || {};
    return {
      account: key,
      access: rows(o.access).map((a) => accessRow(a.listing_id, a, a.refundable, a.tickets)),
      selling: (Array.isArray(o.selling) ? o.selling : []).map(Number),
      serving: (Array.isArray(o.serving) ? o.serving : []).map(Number),
      escrow: o.escrow && typeof o.escrow === "object" ? o.escrow : null,
    };
  }
  const access = [];
  for (const listing of state.listings.slice(0, ACCOUNT_LISTING_LIMIT)) {
    const rec = parse(await read("get_access", [address, listing.id]));
    if (!rec || (wei(rec.paid) === 0n && !rec.unlimited)) continue;
    const refundable = await read("refundable", [address, listing.id]);
    access.push(accessRow(listing.id, rec, refundable, []));
  }
  const selling = state.listings.filter((l) => l.seller === key).map((l) => l.id);
  const escrow = selling.length ? parse(await read("seller_escrow", [address])) : null;
  return { account: key, access, selling, serving: state.listings.filter((l) => l.gateway === key).map((l) => l.id), escrow };
}

// The 402 answer a listing's gateway returns, built in the browser.
export function x402Preview(listing, contract) {
  return {
    x402Version: 1,
    error: "Payment Required",
    accepts: [{
      scheme: "exact",
      network: "eip155:" + STUDIONET_CHAIN_ID,
      asset: "GEN",
      amount: String(listing.price_wei),
      payTo: contract,
      mimeType: "application/json",
      maxTimeoutSeconds: 300,
      extra: {
        contract,
        listingId: listing.id,
        model: MODELS[listing.model] || "unknown",
        gateway: listing.gateway_url || null,
        gatewayAccount: listing.gateway ? "0x" + listing.gateway : null,
        disputeWindowSeconds: listing.dispute_window,
        howToPay: "Call buy_access(listingId) for paywall/subscription or buy_credits(listingId, credits) for metered, with value = price, and wait for finalization.",
        howToReserve: "Make a random 32-byte secret, call reserve_calls(listingId, sha256(secret) as 64 hex) from the buyer account, and wait for finalization.",
        howToRequest: "GET /data/<listingId> with X-Ticket: <ticket id> and X-Ticket-Secret: 0x<secret>. One ticket is one call.",
      },
    }],
  };
}

// ---- writes ----
const OK_CONSENSUS = new Set(["MAJORITY_AGREE", "AGREE"]);
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One fee-aware write through the connected wallet. onState receives
//   { phase: "preparing" | "wallet" | "pending" | "finalized" | "failed", hash?, message? }
// and the promise resolves with the last state. It never throws.
export async function sendWrite(client, call, onState = () => {}, options = {}) {
  const sleep = options.sleep || defaultSleep;
  const intervalMs = options.intervalMs ?? 5000;
  const maxPolls = options.maxPolls ?? 120;
  const { address, functionName, args = [], value = 0n } = call;
  const say = (state) => { onState(state); return state; };
  let hash;
  try {
    say({ phase: "preparing", message: "Checking the call and its network fee…" });
    let estimate;
    try {
      // Studio simulates this exact call: a call the contract would refuse stops here, unsent.
      estimate = await client.estimateTransactionFeesForWrite({ address, functionName, args, value });
    } catch (e) {
      const text = String(e && e.message ? e.message : e);
      if (/UserError|revert|execution failed|rate limit|429/i.test(text)) throw e;
      estimate = await client.estimateTransactionFees(); // fallback: the general estimate
    }
    const fees = { distribution: estimate.distribution, feeValue: estimate.feeValue };
    if (estimate.messageAllocations) fees.messageAllocations = estimate.messageAllocations;
    say({ phase: "wallet", message: "Confirm the transaction in your wallet." });
    hash = await client.writeContract({ address, functionName, args, value, fees });
  } catch (e) {
    return say({ phase: "failed", message: plainError(e) });
  }
  say({ phase: "pending", hash, message: "Sent. Waiting for validators to finalize it — this usually takes a minute or two." });
  let last = null;
  for (let i = 0; i < maxPolls; i++) {
    await sleep(intervalMs);
    try { last = await client.getTransaction({ hash }); } catch (e) {
      if (/rate limit|429/i.test(String(e && e.message))) await sleep(intervalMs * 2);
      continue;
    }
    const status = last && last.statusName;
    if (status === "FINALIZED" || status === "CANCELED" || status === "UNDETERMINED") break;
    if (status) say({ phase: "pending", hash, message: "Sent. Status on the network: " + String(status).toLowerCase().replace(/_/g, " ") + "." });
  }
  if (!last || last.statusName !== "FINALIZED") {
    return say({ phase: "failed", hash, message: last && last.statusName
      ? "The transaction ended as " + String(last.statusName).toLowerCase() + " and was not finalized. Nothing changed."
      : "The transaction was sent but its result could not be read yet. Check it on the explorer before trying again." });
  }
  if (last.txExecutionResultName !== "FINISHED_WITH_RETURN" || !OK_CONSENSUS.has(last.result_name)) {
    return say({ phase: "failed", hash, message: "The transaction was finalized, but the contract refused the call. Nothing changed." });
  }
  return say({ phase: "finalized", hash, message: "Finalized." });
}

// ---- wallet (injected EIP-1193 provider) ----
export function chainParams(chain) {
  return {
    chainId: "0x" + Number(chain.id).toString(16),
    chainName: chain.name,
    rpcUrls: chain.rpcUrls.default.http,
    nativeCurrency: chain.nativeCurrency,
    blockExplorerUrls: chain.blockExplorers && chain.blockExplorers.default ? [chain.blockExplorers.default.url] : [],
  };
}
// Ask for an account, then make sure the wallet is on studionet (switch, and
// add the network first if the wallet does not know it). Returns the address.
export async function connectWallet(provider, chain) {
  if (!provider || typeof provider.request !== "function") throw new Error("No wallet was found in this browser. Install a wallet such as MetaMask, or open this page in your wallet's browser.");
  const accounts = await provider.request({ method: "eth_requestAccounts" });
  const account = Array.isArray(accounts) ? accounts[0] : null;
  if (!isAddress(account)) throw new Error("The wallet returned no account.");
  await ensureChain(provider, chain);
  return account;
}
export async function ensureChain(provider, chain) {
  const params = chainParams(chain);
  const current = await provider.request({ method: "eth_chainId" });
  if (String(current).toLowerCase() === params.chainId) return false;
  try {
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: params.chainId }] });
  } catch (e) {
    if (e && (e.code === 4001 || e.code === -32002)) throw e;
    await provider.request({ method: "wallet_addEthereumChain", params: [params] });
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: params.chainId }] });
  }
  const after = await provider.request({ method: "eth_chainId" });
  if (String(after).toLowerCase() !== params.chainId) throw new Error("The wallet is still on another network. Switch it to GenLayer studionet and try again.");
  return true;
}
