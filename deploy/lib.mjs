// Shared helpers for the Gen402 deploy / interact scripts (studionet,
// genlayer-js 2.x, fee-aware writes).
//
// Studionet charges protocol fees: every write needs a fee deposit, so each
// write is simulated first (estimateTransactionFeesForWrite) and sent with
// the estimated `fees`. Address arguments are wrapped in CalldataAddress —
// a plain "0x..." string reaches the contract as a str and fails with
// "'str' object has no attribute 'as_bytes'".
import { hexToBytes } from "viem";
import { createAccount, createClient } from "genlayer-js";
import { studionet } from "genlayer-js/chains";
import { CalldataAddress, TransactionStatus } from "genlayer-js/types";

export const RPC_URL = process.env.RPC_URL || "https://studio.genlayer.com/api";
export const EXPLORER = "https://explorer-studio.genlayer.com";
export const GEN = 10n ** 18n;

export const addr = (hex) => new CalldataAddress(hexToBytes(hex));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function requireKey(name) {
  const key = (process.env[name] || "").trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    console.error(`${name} env must be 0x + 64 hex (a studionet test key; read from the environment only, never printed or written)`);
    process.exit(2);
  }
  return key;
}

export function requireContract() {
  const contract = (process.env.CONTRACT || "").trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(contract)) { console.error("CONTRACT env must be a 0x address"); process.exit(2); }
  return contract;
}

export const clientFor = (key) => createClient({ chain: studionet, endpoint: RPC_URL, account: createAccount(key) });
export const accountOf = (key) => createAccount(key);

// Studio faucet for throwaway accounts.
export async function fund(address, gen) {
  const r = await fetch(RPC_URL, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sim_fundAccount", params: [address, gen * 1e18] }),
  });
  const j = await r.json();
  if (j.error) throw new Error(`sim_fundAccount: ${JSON.stringify(j.error).slice(0, 200)}`);
}

export async function txInfo(client, hash) {
  const t = await client.getTransaction({ hash });
  return { tx: hash, status: t.statusName, consensus: t.result_name, execution: t.txExecutionResultName };
}

function pickFees(est) {
  const fees = { distribution: est.distribution, feeValue: est.feeValue };
  if (est.messageAllocations) fees.messageAllocations = est.messageAllocations;
  return fees;
}

// Waiting only reads. If the RPC answers a read with a broken page (not a
// rate limit), the transaction is read again directly; nothing is re-sent.
export async function waitFinalized(client, hash) {
  try {
    await client.waitForTransactionReceipt({ hash, status: TransactionStatus.FINALIZED, retries: 150, interval: 6000 });
    return await txInfo(client, hash);
  } catch (e) {
    if (/rate limit/i.test(String(e && e.message))) throw e;
    for (let i = 0; i < 40; i++) {
      await sleep(8000);
      let info = null;
      try { info = await txInfo(client, hash); } catch (e2) { if (/rate limit/i.test(String(e2 && e2.message))) throw e2; }
      if (info && info.status === "FINALIZED") return info;
    }
    throw e;
  }
}

// One fee-aware write, sent once, waited to FINALIZED. Throws if the
// simulation refuses the call or the transaction does not succeed.
export async function write(client, contract, functionName, args = [], value = 0n) {
  const est = await client.estimateTransactionFeesForWrite({ address: contract, functionName, args, value });
  const hash = await client.writeContract({ address: contract, functionName, args, value, fees: pickFees(est) });
  const info = await waitFinalized(client, hash);
  if (info.execution !== "FINISHED_WITH_RETURN") {
    const err = new Error(`${functionName} ${hash} ended ${info.status} / ${info.execution} / ${info.consensus}`);
    err.info = info;
    throw err;
  }
  return info;
}

// A call that is EXPECTED to be refused by the contract. Records what the
// simulation says, then still sends it once (with the default fee estimate)
// so the refusal is also on-chain: the result must not be a success.
export async function writeExpectingRefusal(client, contract, functionName, args = [], value = 0n) {
  let simulation = "simulation unexpectedly accepted the call";
  let simulationRefused = false;
  try {
    await client.estimateTransactionFeesForWrite({ address: contract, functionName, args, value });
  } catch (e) {
    simulationRefused = true;
    simulation = String(e && e.message ? e.message : e).replace(/\s+/g, " ").slice(0, 260);
  }
  const est = await client.estimateTransactionFees();
  const hash = await client.writeContract({ address: contract, functionName, args, value, fees: pickFees(est) });
  const info = await waitFinalized(client, hash);
  return { ...info, simulationRefused, simulation, refused: info.execution !== "FINISHED_WITH_RETURN" };
}

export const read = (client, contract, functionName, args = []) => client.readContract({ address: contract, functionName, args });
export const readJson = async (client, contract, functionName, args = []) => JSON.parse(await read(client, contract, functionName, args));
