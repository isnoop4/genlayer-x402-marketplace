// The studionet adapter against a local stand-in HTTP server (127.0.0.1 only;
// no request leaves this machine): raw RPC helpers, and the hard stop on a
// rate-limit answer, including inside genlayer-js's own read retries.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

process.env.RPC_MIN_INTERVAL_MS = "1";
process.env.RPC_MAX_PER_MINUTE = "1000";
const { createStudioChain } = await import("../deploy/studio-chain.mjs");
const { A, RateLimitError } = await import("../deploy/v2-helpers.mjs");

const seen = [];
let mode = "ok";
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => { body += d; });
  req.on("end", () => {
    const msg = JSON.parse(body);
    seen.push(msg);
    if (mode === "429") { res.writeHead(429, { "retry-after": "0" }); return res.end("Too Many Requests"); }
    const result = msg.method === "eth_getBalance" ? "0xde0b6b3a7640000" : msg.method === "eth_getTransactionCount" ? "0x7" : null;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const rpcUrl = `http://127.0.0.1:${server.address().port}/api`;
const chain = createStudioChain({ rpcUrl, contract: "0x" + "c".repeat(40) });
test.after(() => server.close());

test("raw helpers: balance, transaction count, faucet", async () => {
  const account = chain.newAccount();
  assert.match(account.address, /^0x[0-9a-fA-F]{40}$/);
  assert.equal(chain.addressOf(account.key), account.address);
  assert.equal(await chain.balance(account.address), 10n ** 18n);
  assert.equal(await chain.nonce(account.address), 7);
  await chain.fund(account.address, 3);
  assert.deepEqual(seen.map((m) => m.method), ["eth_getBalance", "eth_getTransactionCount", "sim_fundAccount"]);
  assert.deepEqual(seen[1].params, [account.address, "pending"]);
  assert.deepEqual(seen[2].params, [account.address, 3e18]);
  assert.equal(chain.guard.total, 3);
  assert.equal(chain.at("0x" + "d".repeat(40)).guard, chain.guard, "one guard per process");
});

test("a rate-limit answer stops everything: one request, no library retry, later calls never leave", async () => {
  mode = "429";
  const before = seen.length;
  // readContract is an eth_call, which genlayer-js would retry on HTTP 429.
  await assert.rejects(chain.read("get_config", []), RateLimitError);
  assert.equal(seen.length, before + 1, "exactly one request reached the server");
  mode = "ok";
  await assert.rejects(chain.balance("0x" + "a".repeat(40)), RateLimitError);
  await assert.rejects(chain.read("account_overview", [A("0x" + "a".repeat(40))]), RateLimitError);
  await assert.rejects(chain.send({ key: chain.newAccount().key, fn: "withdraw", args: [] }), RateLimitError);
  await assert.rejects(chain.wait("0x" + "1".repeat(64)), RateLimitError);
  assert.equal(seen.length, before + 1, "nothing was sent after the stop");
  assert.match(chain.guard.tripped, /resumes from the saved state/);
});
