// Milestone 2 live check for GenLayer studionet: fee-aware, one transaction
// at a time, resumable, and every payout proven by eth_getBalance of the
// recipient (and of the contract) before and after.
//
//   CONTRACT=0x<production instance> TEST_CONTRACT=0x<test instance> node deploy/live-check-v2.mjs
//
// Environment (no key is needed: every account here is a throwaway account
// created by this script and funded by the Studio faucet, sim_fundAccount):
//   CONTRACT            production instance (required unless CORE_ON=test and SMOKE=0)
//   TEST_CONTRACT       separate test instance (required). The deliberately
//                       wrong listing is created ONLY here.
//   CORE_ON             test (default) | prod — where the core suite (its own
//                       throwaway seller, two listings) runs. `test` keeps
//                       scripted listings off the production marketplace, which
//                       has no delisting; production then gets the buyer-side
//                       smoke check on a listing that is already there.
//   SMOKE               1 (default) | 0 — the production smoke check (CORE_ON=test only)
//   EXPECTED_DEPLOYER   optional: get_config().deployer of CONTRACT must equal it
//   STATE_FILE          default live-check-v2.state.local.json (git-ignored, mode 600)
//   RESULTS_FILE        default live-check-results.json
//   RPC_MIN_INTERVAL_MS / RPC_MAX_PER_MINUTE   pacing, default 2500 ms / 24 (Studio allows about 30 a minute)
//   POLL_MS / WAIT_MINUTES                     finalization polling, default 10000 ms / 20 min per transaction
//
// Resuming: each transaction's hash is written to STATE_FILE as soon as it is
// sent. Running the same command again confirms a transaction that was sent
// earlier instead of sending it again, and continues with the next step.
// The state file also holds the throwaway accounts' keys and ticket secrets
// (needed to resume); they are removed from it when the run finishes.
//
// Exit codes: 0 all checks pass · 1 a check failed · 2 bad configuration ·
// 3 the RPC answered with a rate limit (stopped, nothing retried) ·
// 4 a transaction is still pending (run again later) · 5 a send has an
// unknown outcome (read the message; nothing was re-sent).
import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  A, ConfigError, GEN, depositProof, fileStore, isAddress, openJournal, payoutProof,
  refusedOnChain, sameAddress, sendOnce, succeeded,
} from "./v2-helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STOP_ERRORS = new Set(["RateLimitError", "PendingError", "UnknownOutcomeError", "ConfigError"]);

export const PRICE = GEN / 10n; // 0.1 GEN per credit
export const HOUR = 3600;
export const FUNDING = { seller: 3, badSeller: 3, gateway: 2, gateway2: 2, buyer: 12 }; // GEN from the Studio faucet

export const LISTINGS = {
  metered: {
    title: "Jakarta Weather Now (live check)",
    description: "Current weather in Jakarta, Indonesia from the Open-Meteo public API: temperature, humidity, weather code and wind speed.",
    data_url: "https://api.open-meteo.com/v1/forecast?latitude=-6.2&longitude=106.8&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m",
    model: 1, price: PRICE,
  },
  paywall: {
    title: "BTC Price Snapshot (live check)",
    description: "Live Bitcoin price in USD from the CoinGecko public API (simple price endpoint). Returns the current BTC/USD price as JSON.",
    data_url: "https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd",
    model: 0, price: GEN,
  },
  // Deliberately wrong: the description promises a gold price, the URL
  // returns Jakarta weather. Created on the TEST instance only.
  wrong: {
    title: "Gold Spot Price in IDR",
    description: "Live gold spot price per gram in Indonesian Rupiah, updated every minute from a bullion market feed.",
    data_url: "https://api.open-meteo.com/v1/forecast?latitude=-6.2&longitude=106.8&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m",
    model: 1, price: PRICE,
  },
};

const newSecret = () => {
  const secret = "0x" + randomBytes(32).toString("hex");
  return { secret, commitment: createHash("sha256").update(Buffer.from(secret.slice(2), "hex")).digest("hex") };
};
const num = (v) => Number(v);

// chains: { prod, test } adapters (deploy/studio-chain.mjs or a test double).
export async function runLiveCheck({ chains, journal, coreOn = "test", smoke = true, expectedDeployer = "", log = console.log, onProgress = () => {} }) {
  if (coreOn !== "test" && coreOn !== "prod") throw new ConfigError("CORE_ON must be test or prod");
  if (!chains.test) throw new ConfigError("a test instance is required: the deliberately wrong listing is never created on the production instance");
  if (coreOn === "prod" && !chains.prod) throw new ConfigError("CORE_ON=prod needs the production instance");
  if (chains.prod && sameAddress(chains.prod.contract, chains.test.contract)) throw new ConfigError("CONTRACT and TEST_CONTRACT must be two different instances");
  const any = chains.test;
  const results = {
    network: "studionet", chainId: 61999, version: "milestone-2",
    contract: chains.prod ? chains.prod.contract : null,
    testContract: chains.test.contract,
    coreOn,
    explorer: any.explorer || null,
    startedAt: journal.data.startedAt, resumed: journal.resumed,
    accounts: {}, transactions: {}, checks: [],
  };

  // ---- accounts: created once, remembered in the journal so a resumed run
  // uses the same ones.
  const accounts = await journal.memo("accounts", async () => {
    const made = {};
    for (const name of Object.keys(FUNDING)) made[name] = any.newAccount();
    return made;
  });
  for (const [name, a] of Object.entries(accounts)) results.accounts[name] = a.address;
  for (const [name, gen] of Object.entries(FUNDING)) {
    await journal.memo(`funded:${name}`, async () => { await any.fund(accounts[name].address, gen); log(`funded ${name} ${accounts[name].address} with ${gen} GEN`); return gen; });
  }

  function suite(chain, instance) {
    const prefix = instance === "test" ? "Test instance · " : "";
    const seen = (key, fn) => journal.memo(`${instance}:${key}`, fn);
    async function tx(label, who, fn, args, value = 0n, expectRefusal = false) {
      const info = await sendOnce(journal, chain, `${instance}:${label}`,
        { key: who.key, from: who.address, fn, args, value, expectRefusal }, log);
      const record = { ...info, instance, contract: chain.contract };
      if (expectRefusal) record.refused = refusedOnChain(info);
      results.transactions[prefix + label] = record;
      onProgress(results);
      if (!expectRefusal && !succeeded(info)) throw new Error(`${fn} ${info.tx} ended ${info.status} / ${info.execution} / ${info.consensus}`);
      return record;
    }
    const balances = (label, payee) => seen(label, async () => ({ payee: (await chain.balance(payee)).toString(), contract: (await chain.balance(chain.contract)).toString() }));
    // A payable call: the contract balance must rise by exactly `value`.
    async function deposit(label, who, fn, args, value) {
      const before = await seen(`before:${label}`, async () => (await chain.balance(chain.contract)).toString());
      const info = await tx(label, who, fn, args, value);
      const after = await seen(`after:${label}`, async () => (await chain.balance(chain.contract)).toString());
      return { info, deposit: depositProof({ amount: value, before, after }) };
    }
    // A call that pays out: recipient and contract balances before / after.
    async function paid(label, who, fn, args, payee, amount) {
      const before = await balances(`before:${label}`, payee);
      const info = await tx(label, who, fn, args);
      const after = await balances(`after:${label}`, payee);
      return { info, payout: payoutProof({ payee, amount, payeeIsSender: sameAddress(payee, who.address), before, after }) };
    }
    async function check(name, expect, fn) {
      const entry = { name: prefix + name, expect, instance, contract: chain.contract };
      try {
        const out = await fn(entry);
        Object.assign(entry, out || {});
        entry.pass = Boolean(entry.pass);
      } catch (e) {
        if (e && STOP_ERRORS.has(e.name)) throw e;
        entry.pass = false;
        entry.error = String(e && e.message ? e.message : e).replace(/\s+/g, " ").slice(0, 400);
      }
      results.checks.push(entry);
      log(`${entry.pass ? "PASS" : "FAIL"}  ${entry.name}${entry.error ? " — " + entry.error : ""}`);
      onProgress(results);
      return entry;
    }
    const create = (label, seller, l, gateway, window) =>
      tx(label, seller, "create_listing", [l.title, l.description, l.data_url, l.model, l.price, A(gateway), "", window]);
    const access = (key, buyer, id) => seen(key, () => chain.readJson("get_access", [A(buyer), id]));
    return { chain, instance, seen, tx, deposit, paid, check, create, access };
  }

  // ------------------------------------------------------------ core suite
  async function coreSuite(s) {
    const { chain } = s;
    const { seller, gateway, gateway2, buyer } = accounts;
    let metered = 0; let paywall = 0;
    const secrets = await journal.memo("core:secrets", async () => [newSecret(), newSecret(), newSecret()]);

    await s.check("a seller lists two data sources, each with its own gateway account and a 1 h dispute window",
      "both listings exist, name the chosen gateway and carry dispute_window 3600", async () => {
        await s.create("create_listing: metered, real source", seller, LISTINGS.metered, gateway.address, HOUR);
        await s.create("create_listing: paywall, real source", seller, LISTINGS.paywall, gateway.address, HOUR);
        const overview = await s.seen("seller-overview", () => chain.readJson("account_overview", [A(seller.address)]));
        const ids = [...overview.selling].map(num).sort((a, b) => a - b);
        [metered, paywall] = ids;
        const listing = await s.seen("metered-listing", () => chain.readJson("get_listing", [metered]));
        return { listingIds: { metered, paywall }, listing,
          pass: ids.length === 2 && sameAddress(listing.gateway, gateway.address) && num(listing.dispute_window) === HOUR && sameAddress(listing.seller, seller.address) };
      });
    if (!metered || !paywall) throw new Error("core suite: the listings were not created, the remaining checks cannot run");

    await s.check("buy access to the paywall listing", "1 GEN enters escrow; the buyer has permanent access; the purchase is HELD", async () => {
      const { deposit } = await s.deposit("buy_access: paywall, 1 GEN", buyer, "buy_access", [paywall], LISTINGS.paywall.price);
      const acc = await s.access("access-paywall", buyer.address, paywall);
      const purchase = await s.seen("purchase-paywall", () => chain.readJson("get_purchase", [num(acc.purchases[0])]));
      return { deposit, access: acc, purchase,
        pass: deposit.arrived && acc.unlimited === true && purchase.state === "HELD" && num(purchase.window) === HOUR };
    });

    let firstPurchase = 0;
    await s.check("buy 4 credits on the metered listing", "0.4 GEN enters escrow; 4 calls left", async () => {
      const { deposit } = await s.deposit("buy_credits: 4 credits, 0.4 GEN", buyer, "buy_credits", [metered, 4], PRICE * 4n);
      const acc = await s.access("access-after-credits", buyer.address, metered);
      firstPurchase = num(acc.purchases[0]);
      return { deposit, access: acc, pass: deposit.arrived && num(acc.calls_left) === 4 && acc.purchases.length === 1 };
    });

    let tickets = [];
    await s.check("reserve 3 call tickets", "3 OPEN tickets, 1 call left; the credits are taken on-chain at reservation", async () => {
      await s.tx("reserve_calls: 3 tickets", buyer, "reserve_calls", [metered, secrets.map((x) => x.commitment).join(",")]);
      const acc = await s.access("access-after-reserve", buyer.address, metered);
      tickets = (acc.tickets || []).map(num);
      return { tickets, access: acc, pass: tickets.length === 3 && num(acc.calls_left) === 1 && num(acc.open_tickets) === 3 };
    });
    if (tickets.length !== 3) throw new Error("core suite: no tickets, the remaining checks cannot run");

    await s.check("an account that is not the listing's gateway cannot consume a ticket",
      "consume_ticket with the right secret from another account is refused on-chain; the ticket stays OPEN", async () => {
        const info = await s.tx("consume_ticket by a wrong gateway — must be refused", gateway2, "consume_ticket", [tickets[0], secrets[0].secret], 0n, true);
        const ticket = await s.seen("ticket-after-wrong-gateway", () => chain.readJson("get_ticket", [tickets[0]]));
        return { refusal: info, ticket, pass: info.refused === true && ticket.state === "OPEN" && ticket.usable === true };
      });

    await s.check("the listing's gateway consumes the ticket", "consume_ticket succeeds; the ticket is CONSUMED", async () => {
      const info = await s.tx("consume_ticket by the listing's gateway", gateway, "consume_ticket", [tickets[0], secrets[0].secret]);
      const ticket = await s.seen("ticket-after-consume", () => chain.readJson("get_ticket", [tickets[0]]));
      return { consumption: info, ticket, pass: ticket.state === "CONSUMED" };
    });

    let secondPurchase = 0;
    await s.check("set_listing_window changes only new purchases",
      "window set to 7200 s: the earlier purchase keeps 3600 s, a purchase made afterwards gets 7200 s", async () => {
        await s.tx("set_listing_window: 7200 s", seller, "set_listing_window", [metered, 2 * HOUR]);
        const { deposit } = await s.deposit("buy_credits: 1 credit after the window change", buyer, "buy_credits", [metered, 1], PRICE);
        const acc = await s.access("access-after-window", buyer.address, metered);
        secondPurchase = num(acc.purchases[acc.purchases.length - 1]);
        const older = await s.seen("purchase-before-window", () => chain.readJson("get_purchase", [firstPurchase]));
        const newer = await s.seen("purchase-after-window", () => chain.readJson("get_purchase", [secondPurchase]));
        const listing = await s.seen("listing-after-window", () => chain.readJson("get_listing", [metered]));
        return { deposit, olderPurchase: older, newerPurchase: newer, listingWindow: num(listing.dispute_window),
          pass: deposit.arrived && secondPurchase !== firstPurchase && num(older.window) === HOUR && num(newer.window) === 2 * HOUR && num(listing.dispute_window) === 2 * HOUR };
      });

    const dueOf = (activity, id) => { const p = (activity.purchases || []).find((x) => num(x.id) === id); return p ? num(p.release_due) : 0; };
    await s.check("set_listing_gateway restarts the hold clock of payments still in escrow",
      "after the gateway account changes, each held purchase is due at (change time + its own window), later than before", async () => {
        const before = await s.seen("activity-before-gateway", () => chain.readJson("recent_activity", [20]));
        await s.tx("set_listing_gateway: new gateway account", seller, "set_listing_gateway", [metered, A(gateway2.address), ""]);
        const after = await s.seen("activity-after-gateway", () => chain.readJson("recent_activity", [20]));
        const listing = await s.seen("listing-after-gateway", () => chain.readJson("get_listing", [metered]));
        const changedAt = num(listing.gateway_changed_at);
        const due = {
          first: { before: dueOf(before, firstPurchase), after: dueOf(after, firstPurchase), window: HOUR },
          second: { before: dueOf(before, secondPurchase), after: dueOf(after, secondPurchase), window: 2 * HOUR },
        };
        const restarted = (d) => d.before > 0 && d.after === changedAt + d.window && d.after > d.before;
        return { gatewayChangedAt: changedAt, releaseDue: due, gatewayNow: listing.gateway,
          pass: changedAt > 0 && sameAddress(listing.gateway, gateway2.address) && restarted(due.first) && restarted(due.second) };
      });

    await s.check("a ticket reserved before the change is served by the new gateway",
      "consume_ticket from the new gateway account succeeds", async () => {
        const info = await s.tx("consume_ticket by the new gateway", gateway2, "consume_ticket", [tickets[1], secrets[1].secret]);
        const ticket = await s.seen("ticket-after-new-gateway", () => chain.readJson("get_ticket", [tickets[1]]));
        return { consumption: info, ticket, pass: ticket.state === "CONSUMED" };
      });

    await s.check("the seller cannot withdraw while payments are held and there is no verdict",
      "withdraw is refused on-chain", async () => {
        const info = await s.tx("withdraw inside the window, no verdict — must be refused", seller, "withdraw", [], 0n, true);
        return { refusal: info, pass: info.refused === true };
      });

    let verdict = null;
    await s.check("verify_delivery on the metered listing", "validators fetch the source and agree on MATCH", async () => {
      await s.tx("verify_delivery: metered listing", buyer, "verify_delivery", [metered]);
      verdict = await s.seen("verdict-metered", () => chain.readJson("get_verdict", [metered]));
      return { verdict, pass: Boolean(verdict) && verdict.verdict === "MATCH" };
    });

    await s.check("seller withdraw after MATCH",
      "the 0.5 GEN of the verified listing arrives in the seller's account (eth_getBalance before/after); the paywall payment of the unverified listing stays held", async () => {
        const escrow = await s.seen("escrow-before-withdraw", () => chain.readJson("seller_escrow", [A(seller.address)]));
        const amount = BigInt(escrow.withdrawable_now);
        const { payout } = await s.paid("withdraw after MATCH", seller, "withdraw", [], seller.address, amount);
        const after = await s.seen("escrow-after-withdraw", () => chain.readJson("seller_escrow", [A(seller.address)]));
        return { escrowBefore: escrow, payout, escrowAfter: after,
          pass: amount === PRICE * 5n && payout.arrived && BigInt(after.withdrawable_now) === 0n && BigInt(after.held) === LISTINGS.paywall.price };
      });
  }

  // ------------------------------------------------- wrong listing (test only)
  async function wrongSuite(s) {
    const { chain } = s;
    const { badSeller, gateway, buyer } = accounts;
    let listingId = 0;
    const secrets = await journal.memo("wrong:secrets", async () => [newSecret(), newSecret(), newSecret()]);
    let tickets = [];

    await s.check("a deliberately wrong listing is sold and partly used",
      "listing created (gold price promised, weather delivered); 4 credits bought, 3 tickets reserved, 1 consumed by its gateway", async () => {
        await s.create("create_listing: deliberately wrong source", badSeller, LISTINGS.wrong, gateway.address, HOUR);
        const overview = await s.seen("bad-seller-overview", () => chain.readJson("account_overview", [A(badSeller.address)]));
        listingId = num(overview.selling[overview.selling.length - 1]);
        const { deposit } = await s.deposit("buy_credits: 4 credits on the wrong listing", buyer, "buy_credits", [listingId, 4], PRICE * 4n);
        await s.tx("reserve_calls: 3 tickets on the wrong listing", buyer, "reserve_calls", [listingId, secrets.map((x) => x.commitment).join(",")]);
        const acc = await s.access("wrong-access-after-reserve", buyer.address, listingId);
        tickets = (acc.tickets || []).map(num);
        await s.tx("consume_ticket on the wrong listing", gateway, "consume_ticket", [tickets[0], secrets[0].secret]);
        return { listingId, deposit, tickets, pass: deposit.arrived && tickets.length === 3 };
      });
    if (!listingId || tickets.length !== 3) throw new Error("wrong-listing suite: setup failed, the remaining checks cannot run");

    await s.check("verify_delivery on the wrong listing", "validators agree on MISMATCH", async () => {
      await s.tx("verify_delivery: wrong listing", buyer, "verify_delivery", [listingId]);
      const verdict = await s.seen("verdict-wrong", () => chain.readJson("get_verdict", [listingId]));
      return { verdict, pass: Boolean(verdict) && verdict.verdict === "MISMATCH" };
    });

    await s.check("the seller of the wrong listing cannot withdraw", "withdraw is refused on-chain: the payment is frozen by the verdict", async () => {
      const info = await s.tx("withdraw by the wrong listing's seller — must be refused", badSeller, "withdraw", [], 0n, true);
      return { refusal: info, pass: info.refused === true };
    });

    await s.check("partial refund: 4 credits bought, 1 consumed -> the 3 unused are refunded",
      "0.3 GEN arrives in the buyer's account (eth_getBalance before/after); open tickets are voided", async () => {
        const refundable = BigInt(await s.seen("refundable", async () => String(await chain.read("refundable", [A(buyer.address), listingId]))));
        const { payout } = await s.paid("request_refund: unused part", buyer, "request_refund", [listingId], buyer.address, refundable);
        const acc = await s.access("wrong-access-after-refund", buyer.address, listingId);
        const openTicket = await s.seen("wrong-open-ticket-after-refund", () => chain.readJson("get_ticket", [tickets[1]]));
        return { refundable: refundable.toString(), payout, accessAfter: acc, openTicketAfter: openTicket,
          pass: refundable === PRICE * 3n && payout.arrived && num(acc.calls_left) === 0 && openTicket.usable === false };
      });

    await s.check("the seller keeps only the consumed call",
      "0.1 GEN arrives in the seller's account (eth_getBalance before/after); nothing is left in escrow", async () => {
        const escrow = await s.seen("bad-escrow-before-withdraw", () => chain.readJson("seller_escrow", [A(badSeller.address)]));
        const amount = BigInt(escrow.withdrawable_now);
        const { payout } = await s.paid("withdraw: the consumed call only", badSeller, "withdraw", [], badSeller.address, amount);
        const after = await s.seen("bad-escrow-after-withdraw", () => chain.readJson("seller_escrow", [A(badSeller.address)]));
        return { escrowBefore: escrow, payout, escrowAfter: after,
          pass: amount === PRICE && payout.arrived && BigInt(after.held) === 0n && BigInt(after.available) === 0n };
      });
  }

  // ---------------------------------------- production smoke (buyer side only)
  async function smokeSuite(s) {
    const { chain } = s;
    const { gateway2, buyer } = accounts;
    let listing = null;
    await s.check("the production instance is the milestone-2 contract with its seeded listings",
      "market_snapshot(): version milestone-2, the expected deployer, at least one metered listing", async () => {
        const market = await s.seen("market", () => chain.readJson("market_snapshot", []));
        listing = [...market.listings].filter((l) => num(l.model) === 1).sort((a, b) => num(a.id) - num(b.id))[0] || null;
        const deployerOk = !expectedDeployer || sameAddress(market.config.deployer, expectedDeployer);
        return { config: market.config, listings: market.listings.length, smokeListing: listing ? { id: num(listing.id), title: listing.title, gateway: listing.gateway } : null,
          pass: market.config.version === "milestone-2" && deployerOk && Boolean(listing) };
      });
    if (!listing) throw new Error("smoke: no metered listing on the production instance");
    const id = num(listing.id);
    const price = BigInt(listing.price_wei);
    const secret = (await journal.memo("smoke:secrets", async () => [newSecret()]))[0];
    let ticket = 0;

    await s.check(`a new buyer buys 2 credits on listing #${id} and reserves a call`, "the payment enters escrow; 1 OPEN ticket, 1 call left", async () => {
      const { deposit } = await s.deposit(`buy_credits: 2 credits on listing #${id}`, buyer, "buy_credits", [id, 2], price * 2n);
      await s.tx(`reserve_calls: 1 ticket on listing #${id}`, buyer, "reserve_calls", [id, secret.commitment]);
      const acc = await s.access("smoke-access", buyer.address, id);
      ticket = num((acc.tickets || [])[0]);
      return { deposit, access: acc, ticket, pass: deposit.arrived && ticket > 0 && num(acc.calls_left) === 1 && num(acc.open_tickets) === 1 };
    });

    if (ticket) {
      await s.check(`an account that is not the gateway of listing #${id} cannot consume its ticket`, "refused on-chain; the ticket stays OPEN", async () => {
        const info = await s.tx(`consume_ticket on listing #${id} by a wrong gateway — must be refused`, gateway2, "consume_ticket", [ticket, secret.secret], 0n, true);
        const t = await s.seen("smoke-ticket", () => chain.readJson("get_ticket", [ticket]));
        return { refusal: info, ticket: t, pass: info.refused === true && t.state === "OPEN" };
      });
    }

    await s.check(`verify_delivery on listing #${id}`, "validators fetch the real source and agree on MATCH", async () => {
      await s.tx(`verify_delivery: listing #${id}`, buyer, "verify_delivery", [id]);
      const verdict = await s.seen("smoke-verdict", () => chain.readJson("get_verdict", [id]));
      return { verdict, pass: Boolean(verdict) && verdict.verdict === "MATCH" };
    });
  }

  const guarded = async (name, fn) => {
    try { await fn(); } catch (e) {
      if (e && STOP_ERRORS.has(e.name)) throw e;
      results.checks.push({ name: `${name}: stopped early`, expect: "the suite runs to its end", pass: false, error: String(e && e.message ? e.message : e).slice(0, 400) });
      log(`FAIL  ${name}: ${e && e.message ? e.message : e}`);
    }
  };
  if (coreOn === "prod") await guarded("core suite", () => coreSuite(suite(chains.prod, "production")));
  else {
    if (chains.prod && smoke) await guarded("production smoke check", () => smokeSuite(suite(chains.prod, "production")));
    await guarded("core suite", () => coreSuite(suite(chains.test, "test")));
  }
  await guarded("wrong-listing suite", () => wrongSuite(suite(chains.test, "test")));

  results.passed = results.checks.filter((c) => c.pass).length;
  results.failed = results.checks.length - results.passed;
  results.finishedAt = new Date().toISOString();
  return results;
}

// Removes what is only needed to resume (throwaway keys, ticket secrets).
export function scrubJournal(journal) {
  const memo = journal.data.memo;
  if (memo.accounts) for (const a of Object.values(memo.accounts)) delete a.key;
  for (const k of Object.keys(memo)) if (k.endsWith(":secrets")) memo[k] = "removed after the run finished";
  journal.data.finishedAt = new Date().toISOString();
  journal.save();
}

// --------------------------------------------------------------------- CLI
async function main() {
  const env = process.env;
  const coreOn = (env.CORE_ON || "test").trim();
  const smoke = (env.SMOKE || "1").trim() !== "0";
  const prodAddress = (env.CONTRACT || "").trim();
  const testAddress = (env.TEST_CONTRACT || "").trim();
  const expectedDeployer = (env.EXPECTED_DEPLOYER || "").trim();
  if (!isAddress(testAddress)) throw new ConfigError("TEST_CONTRACT env must be the 0x address of the separate test instance");
  const needsProd = coreOn === "prod" || smoke;
  if (needsProd && !isAddress(prodAddress)) throw new ConfigError("CONTRACT env must be the 0x address of the production instance (or run with CORE_ON=test SMOKE=0)");
  if (expectedDeployer && !isAddress(expectedDeployer)) throw new ConfigError("EXPECTED_DEPLOYER must be a 0x address");
  if (coreOn !== "test" && coreOn !== "prod") throw new ConfigError("CORE_ON must be test or prod");
  if (needsProd && sameAddress(prodAddress, testAddress)) throw new ConfigError("CONTRACT and TEST_CONTRACT must be two different instances");
  const stateFile = path.resolve(ROOT, env.STATE_FILE || "live-check-v2.state.local.json");
  if (!/\.local\.json$/.test(stateFile)) throw new ConfigError("STATE_FILE must end in .local.json (git-ignored): it holds throwaway keys while a run is open");
  const resultsFile = path.resolve(ROOT, env.RESULTS_FILE || "live-check-results.json");

  const journal = openJournal(fileStore(stateFile), { contract: needsProd ? prodAddress.toLowerCase() : null, testContract: testAddress.toLowerCase(), coreOn, smoke });
  if (journal.data.finishedAt) {
    console.log(`This run already finished at ${journal.data.finishedAt} (${path.basename(stateFile)}). Move that file away to start a new run.`);
    return 0;
  }
  const { createStudioChain } = await import("./studio-chain.mjs");
  const test = createStudioChain({ contract: testAddress });
  const prod = needsProd ? createStudioChain({ contract: prodAddress }) : null;
  const guard = test.guard;
  const writeResults = (r) => writeFileSync(resultsFile, JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
  let latest = null;
  console.log(`Gen402 milestone-2 live check · core suite on the ${coreOn === "prod" ? "production" : "test"} instance${journal.resumed ? " · RESUMING from " + path.basename(stateFile) : ""}`);
  try {
    const results = await runLiveCheck({ chains: { prod, test }, journal, coreOn, smoke, expectedDeployer, onProgress: (r) => { latest = r; } });
    results.rpcRequests = guard.total;
    writeResults(results);
    // Throwaway keys and secrets are removed once every check passed. After a
    // failed run the state stays as it is, so the same command can be run
    // again (finished transactions are never re-sent); delete the state file
    // by hand when the failure has been looked at.
    if (results.failed === 0) scrubJournal(journal);
    else console.log(`State kept in ${path.basename(stateFile)} (mode 600, git-ignored; holds throwaway keys only).`);
    console.log(`\n${results.passed} of ${results.checks.length} checks pass · ${Object.keys(results.transactions).length} transactions · ${guard.total} RPC requests in this process`);
    console.log(`Wrote ${path.basename(resultsFile)}`);
    return results.failed === 0 ? 0 : 1;
  } catch (e) {
    if (latest) writeResults({ ...latest, finishedAt: null, stopped: { reason: e.name, message: e.message, at: new Date().toISOString() }, rpcRequests: guard.total });
    throw e;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code), (e) => {
    const stop = e && STOP_ERRORS.has(e.name);
    console.error(`\n${stop ? "STOPPED" : "ERROR"}: ${e && e.message ? e.message : e}`);
    if (stop && e.name !== "ConfigError") console.error("The run state is saved. Nothing is retried automatically.");
    process.exit(stop ? e.exitCode : 1);
  });
}
