// Offline test double for the chain adapter used by deploy/live-check-v2.mjs:
// the same interface as deploy/studio-chain.mjs, but every call goes to the
// REAL contract running in gltest direct mode (tests/helpers/direct_bridge.py).
// No network, no key.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PYTHON = path.resolve(HERE, "..", "..", ".venv", "bin", "python");
export const bridgeAvailable = () => existsSync(PYTHON);
const FEE = 10n ** 14n; // flat fee per write, paid by the sender

const wire = (a) => (typeof a === "bigint" ? { $int: a.toString() } : a);

export async function createDirectChain({ label, verdicts = [[".*", "MATCH"]], deployer = "0x" + "d".repeat(40) } = {}) {
  const child = spawn(PYTHON, [path.join(HERE, "direct_bridge.py")], { stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d; });
  const waiting = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    const w = waiting.shift();
    if (!w) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return w.reject(new Error("bridge said: " + line.slice(0, 200))); }
    if (msg.ok) w.resolve(msg.result); else w.reject(new Error(msg.error));
  });
  child.on("exit", (code, signal) => { stderr += ` [exit ${code} ${signal}]`; while (waiting.length) waiting.shift().reject(new Error("bridge exited: " + stderr.slice(-400))); });
  const ask = (msg) => new Promise((resolve, reject) => { waiting.push({ resolve, reject }); child.stdin.write(JSON.stringify(msg) + "\n"); });

  await ask({ op: "deploy", sender: deployer });
  await ask({ op: "mock", verdicts });

  const contract = "0x" + (label === "test" ? "7e57" : "c0de") + randomBytes(18).toString("hex");
  const nonces = new Map();
  const finals = new Map();
  const chain = {
    contract, explorer: "offline",
    calls: { reads: 0, sends: 0, balances: 0, nonces: 0, waits: 0 },
    // Test hooks: throw from here to simulate an interruption.
    hooks: { beforeSend: null, afterSend: null, beforeWait: null },
    newAccount() { const key = "0x" + randomBytes(32).toString("hex"); return { key, address: "0x" + randomBytes(20).toString("hex") }; },
    fund: (address, gen) => ask({ op: "fund", address, wei: (BigInt(gen) * 10n ** 18n).toString() }),
    async balance(address) { chain.calls.balances += 1; return BigInt(await ask({ op: "balance", address: address === contract ? "contract" : address })); },
    async nonce(address) { chain.calls.nonces += 1; return nonces.get(address.toLowerCase()) || 0; },
    async read(fn, args = []) { chain.calls.reads += 1; return ask({ op: "read", fn, args: args.map(wire) }); },
    async readJson(fn, args = []) { const raw = await chain.read(fn, args); return raw ? JSON.parse(raw) : null; },
    async send({ from, fn, args = [], value = 0n, expectRefusal = false }) {
      if (chain.hooks.beforeSend) await chain.hooks.beforeSend({ from, fn });
      chain.calls.sends += 1;
      const r = await ask({ op: "write", sender: from, fn, args: args.map(wire), value: BigInt(value).toString(), fee: FEE.toString() });
      nonces.set(from.toLowerCase(), (nonces.get(from.toLowerCase()) || 0) + 1);
      const hash = "0x" + randomBytes(32).toString("hex");
      finals.set(hash, { tx: hash, status: "FINALIZED", consensus: "MAJORITY_AGREE", execution: r.executed ? "FINISHED_WITH_RETURN" : "FINISHED_WITH_ERROR" });
      if (chain.hooks.afterSend) await chain.hooks.afterSend({ from, fn, hash });
      return { hash, feeSource: r.executed ? "simulated" : "default", simulationRefused: !r.executed, ...(r.executed ? {} : { simulation: r.error, expectRefusal }) };
    },
    async wait(hash) {
      if (chain.hooks.beforeWait) await chain.hooks.beforeWait({ hash });
      chain.calls.waits += 1;
      const f = finals.get(hash);
      if (!f) throw new Error("unknown transaction " + hash);
      return f;
    },
    warp: (seconds) => ask({ op: "warp", seconds }),
    close() { child.stdin.end(); child.kill(); },
  };
  return chain;
}

// On a real network one faucet call funds the account everywhere. Each bridge
// keeps its own ledger, so funding through one chain funds the others too.
export function shareFaucet(...chains) {
  const originals = chains.map((c) => c.fund);
  for (const c of chains) c.fund = async (address, gen) => { for (const fund of originals) await fund(address, gen); };
}
