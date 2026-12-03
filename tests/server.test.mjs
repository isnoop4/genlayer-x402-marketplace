// HTTP-level checks: the real gateway/server.js started in DEMO mode (no
// contract, no network).
//   node --test tests/*.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 18000 + Math.floor(Math.random() * 2000);
const BASE = `http://127.0.0.1:${PORT}`;
let child;

before(async () => {
  const env = { ...process.env, PORT: String(PORT), GATEWAY_ID: BASE };
  delete env.CONTRACT_ADDRESS; delete env.GATEWAY_PRIVATE_KEY;
  child = spawn(process.execPath, [path.join(ROOT, "gateway", "server.js")], { env, stdio: "ignore" });
  for (let i = 0; i < 50; i += 1) {
    try { if ((await fetch(`${BASE}/health`)).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("gateway did not start");
});
after(() => child && child.kill("SIGTERM"));

test("HTTP: no ticket -> 402 with the x402 body and ticket instructions", async () => {
  const r = await fetch(`${BASE}/data/2`);
  assert.equal(r.status, 402);
  const j = await r.json();
  assert.equal(j.x402Version, 1);
  assert.match(j.accepts[0].extra.howToReserve, /reserve_calls/);
  assert.match(j.accepts[0].extra.howToRequest, /X-Ticket/);
});

test("HTTP: tx hash + address headers only -> 402", async () => {
  const r = await fetch(`${BASE}/data/1`, { headers: { "X-Payment": "0x" + "ab".repeat(32), "X-Buyer": "0x" + "12".repeat(20) } });
  assert.equal(r.status, 402);
  assert.match(r.headers.get("x-gen402-reason"), /not accepted as proof/);
});

test("HTTP: malformed ticket headers -> 401; a ticket in demo mode releases nothing", async () => {
  const bad = await fetch(`${BASE}/data/1`, { headers: { "X-Ticket": "1; DROP", "X-Ticket-Secret": "0x" + "ab".repeat(32) } });
  assert.equal(bad.status, 401);
  const short = await fetch(`${BASE}/data/1`, { headers: { "X-Ticket": "1", "X-Ticket-Secret": "0x1234" } });
  assert.equal(short.status, 401);
  const demo = await fetch(`${BASE}/data/1`, { headers: { "X-Ticket": "1", "X-Ticket-Secret": "0x" + "ab".repeat(32) } });
  assert.equal(demo.status, 503);
  assert.match(demo.headers.get("x-gen402-reason"), /demo mode/);
  assert.equal((await fetch(`${BASE}/data/999`)).status, 404);
  assert.equal((await fetch(`${BASE}/ticket/abc`)).status, 400);
  assert.equal((await fetch(`${BASE}/ticket/1`)).status, 503);
});

test("HTTP: the removed challenge route is gone; health reports tickets disabled without a key", async () => {
  assert.equal((await fetch(`${BASE}/challenge/1?buyer=0x${"12".repeat(20)}`)).status, 404);
  const h = await (await fetch(`${BASE}/health`)).json();
  assert.equal(h.demoMode, true);
  assert.equal(h.ticketsEnabled, false);
});

test("HTTP: page and scripts are served with a CSP that forbids inline script", async () => {
  const page = await fetch(`${BASE}/`);
  assert.equal(page.status, 200);
  const csp = page.headers.get("content-security-policy");
  assert.match(csp, /script-src 'self'(;|$)/);
  assert.ok(!/script-src[^;]*unsafe-inline/.test(csp));
  const html = await page.text();
  assert.ok(!/<script>(?!\s*<\/script>)/.test(html), "page has an inline script block");
  for (const f of ["/render.js", "/app.js"]) assert.equal((await fetch(BASE + f)).status, 200);
});

test("HTTP: /listings reports which listings this gateway serves; no key means no gateway account", async () => {
  const j = await (await fetch(`${BASE}/listings`)).json();
  assert.equal(j.gatewayAccount, null);
  assert.equal(j.ticketsEnabled, false);
  assert.ok(j.listings.length >= 3);
  for (const l of j.listings) assert.equal(typeof l.served_here, "boolean");
});
