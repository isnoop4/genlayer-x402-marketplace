// Gen402 project page: the live read, kept apart from the DOM so it can be
// tested with a fake chain (tests/live.test.mjs).
//
// Studionet answers about 30 requests a minute. One page load therefore reads
// one call at a time with a short gap, retries a failed call with a growing
// wait, and never spends more than MAX_ATTEMPTS requests in total. A section
// is reported as read only when every call it needs succeeded; otherwise the
// page shows the recorded snapshot for that section, never a partial list.
export const LIMITS = { verdicts: 5, sellers: 2, tickets: 4, purchases: 4 };
export const MAX_ATTEMPTS = 24;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function lastIds(count, max) {
  const n = Number(count);
  if (!Number.isInteger(n) || n < 1) return [];
  const ids = [];
  for (let id = n; id >= 1 && ids.length < max; id--) ids.push(id);
  return ids;
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timed out after " + Math.round(ms / 1000) + " s")), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// read(functionName, args) -> raw contract answer. wrapAddress(hex) -> calldata address.
export async function readContractState(read, options = {}) {
  const sleep = options.sleep || defaultSleep;
  const wrapAddress = options.wrapAddress || ((hex) => hex);
  const gapMs = options.gapMs ?? 300;
  const waits = options.waits || [1500, 4000];
  const timeoutMs = options.timeoutMs ?? 12000;
  const maxAttempts = options.maxAttempts ?? MAX_ATTEMPTS;
  const onProgress = options.onProgress || (() => {});
  let attempts = 0;

  async function call(functionName, args = []) {
    let lastError = new Error("request budget for this page load is used up");
    for (let i = 0; i <= waits.length; i++) {
      if (attempts >= maxAttempts) break;
      if (attempts > 0) await sleep(i === 0 ? gapMs : waits[i - 1]);
      attempts++;
      try { return await withTimeout(Promise.resolve().then(() => read(functionName, args)), timeoutMs); }
      catch (e) { lastError = e; }
    }
    throw lastError;
  }
  const json = async (functionName, args) => { const raw = await call(functionName, args); return raw ? JSON.parse(raw) : null; };
  // A section is all-or-nothing.
  async function section(name, build) {
    try { const data = await build(); onProgress(name, true); return { ok: true, data }; }
    catch (e) { onProgress(name, false); return { ok: false, data: null, error: String(e && e.message ? e.message : e) }; }
  }

  // Core: without these there is no live page at all (the caller falls back).
  const listings = await json("list_listings");
  if (!Array.isArray(listings) || listings.length === 0) throw new Error("no listings returned");
  const config = (await json("get_config")) || {};
  const contract_balance = String(await call("contract_balance"));
  onProgress("core", true);

  const verdicts = await section("verdicts", async () => {
    const out = {};
    for (const l of listings.slice(0, LIMITS.verdicts)) out[String(l.id)] = await json("get_verdict", [l.id]);
    return out;
  });
  const escrow = await section("escrow", async () => {
    const sellers = [...new Set(listings.map((l) => String(l.seller || "")).filter((s) => /^[0-9a-fA-F]{40}$/.test(s)))];
    const out = [];
    for (const seller of sellers.slice(0, LIMITS.sellers)) out.push({ seller, escrow: await json("seller_escrow", [wrapAddress("0x" + seller)]) });
    return out;
  });
  const purchases = await section("purchases", async () => {
    const out = [];
    for (const id of lastIds(config.purchases, LIMITS.purchases)) {
      const p = await json("get_purchase", [id]);
      if (!p) throw new Error("purchase " + id + " came back empty");
      out.push(p);
    }
    return out;
  });
  const tickets = await section("tickets", async () => {
    const out = [];
    for (const id of lastIds(config.tickets, LIMITS.tickets)) {
      const t = await json("get_ticket", [id]);
      if (!t) throw new Error("ticket " + id + " came back empty");
      out.push(t);
    }
    return out;
  });
  return { listings, config, contract_balance, verdicts, escrow, purchases, tickets, attempts,
    complete: verdicts.ok && escrow.ok && purchases.ok && tickets.ok };
}
