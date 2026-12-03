// Gen402 gateway — studionet adapter (genlayer-js 2.x, fee-aware writes).
// Kept apart from core.js so the access logic can be tested with a fake chain.
//
// Studionet charges protocol fees (Consensus v0.6): every write carries a fee
// deposit, and an account with no GEN cannot write at all. The gateway account
// therefore needs a small GEN balance.
//
// Address arguments must be wrapped in CalldataAddress: genlayer-js 2.x passes
// a "0x..." string through as a str, and the contract fails with
// "'str' object has no attribute 'as_bytes'".
import { hexToBytes } from "viem";
import { CalldataAddress } from "genlayer-js/types";

export const toAddr = (hex) => new CalldataAddress(hexToBytes(hex));

const OK_CONSENSUS = new Set(["MAJORITY_AGREE", "AGREE"]);
// Contract messages that mean "this ticket can never be consumed (again)".
const REJECT_RE = /already consumed|not open|voided by a refund|Wrong ticket secret|Ticket not found|Only the gateway of this listing/i;

export async function createStudionetChain({ rpcUrl, contractAddress, gatewayPrivateKey, finalizeRetries = 100, finalizeIntervalMs = 6000, log = () => {} }) {
  const sdk = await import("genlayer-js");
  const { studionet } = await import("genlayer-js/chains");

  let account = null;
  const config = { chain: studionet, endpoint: rpcUrl };
  if (gatewayPrivateKey) {
    account = sdk.createAccount(gatewayPrivateKey.startsWith("0x") ? gatewayPrivateKey : `0x${gatewayPrivateKey}`);
    config.account = account;
  }
  const client = sdk.createClient(config);

  const read = (functionName, args = []) => client.readContract({ address: contractAddress, functionName, args });
  // State as of the latest FINALIZED transaction only.
  const readFinal = (functionName, args = []) =>
    client.readContract({ address: contractAddress, functionName, args, transactionHashVariant: "latest-final" });

  async function feesFor(functionName, args, value = 0n) {
    const est = await client.estimateTransactionFeesForWrite({ address: contractAddress, functionName, args, value });
    const fees = { distribution: est.distribution, feeValue: est.feeValue };
    if (est.messageAllocations) fees.messageAllocations = est.messageAllocations;
    return fees;
  }

  // Poll until the transaction is FINALIZED. A failed poll (RPC hiccup, rate
  // limit) is not an outcome: keep waiting until the deadline. Only a
  // FINALIZED transaction with a successful execution result counts.
  async function finalizedOutcome(hash) {
    let last = null;
    for (let i = 0; i < finalizeRetries; i += 1) {
      await new Promise((r) => setTimeout(r, finalizeIntervalMs));
      let t;
      try { t = await client.getTransaction({ hash }); } catch { continue; }
      last = t;
      if (t.statusName === "FINALIZED" || t.statusName === "CANCELED" || t.statusName === "UNDETERMINED") break;
    }
    if (!last) throw new Error("no status could be read");
    const finalized = last.statusName === "FINALIZED";
    const success = finalized && last.txExecutionResultName === "FINISHED_WITH_RETURN" && OK_CONSENSUS.has(last.result_name);
    return {
      finalized, success, status: last.statusName, execution: last.txExecutionResultName, consensus: last.result_name,
    };
  }

  async function getTicket(ticketId) {
    const raw = await readFinal("get_ticket", [ticketId]);
    return raw ? JSON.parse(raw) : null;
  }

  return {
    client,
    gatewayAddress: account ? account.address : null,
    canConsume: () => account !== null,
    read,
    readFinal,
    getTicket,

    // Consume one ticket and report only what the chain confirms.
    async consumeTicket(ticketId, secretHex) {
      if (!account) return { finalized: false, success: false, reason: "no gateway key configured" };
      const args = [ticketId, secretHex];
      // Studio simulates this exact call first. If the simulation fails the
      // call would revert (ticket consumed, voided, wrong secret, or this
      // account is not the gateway the listing names), so nothing is sent and
      // nothing is released.
      let fees;
      try {
        fees = await feesFor("consume_ticket", args);
      } catch (e) {
        const text = String(e && e.message ? e.message : e);
        return {
          finalized: false, success: false, rejected: REJECT_RE.test(text),
          reason: `consume_ticket simulation failed (${text.slice(0, 160)})`,
        };
      }
      const hash = await client.writeContract({ address: contractAddress, functionName: "consume_ticket", args, value: 0n, fees });
      log(`consume_ticket(${ticketId}) sent: ${hash}`);
      let outcome;
      try {
        outcome = await finalizedOutcome(hash);
      } catch (e) {
        return { finalized: false, success: false, hash, reason: `consume_ticket ${hash} could not be confirmed (${String(e.message).slice(0, 100)})` };
      }
      if (!outcome.finalized) {
        return { ...outcome, success: false, hash, reason: `consume_ticket ${hash} is ${outcome.status}, not FINALIZED` };
      }
      if (!outcome.success) {
        // Finalized with an error: the contract refused it (for example a
        // second gateway instance consumed the same ticket first).
        return { ...outcome, hash, rejected: outcome.execution === "FINISHED_WITH_ERROR", reason: `consume_ticket ${hash} ended ${outcome.status} / ${outcome.execution} / ${outcome.consensus}` };
      }
      return { ...outcome, hash };
    },

    // Used by POST /verify/:id (the gateway pays the fee).
    async verifyDelivery(listingId) {
      if (!account) throw new Error("no gateway key configured");
      const fees = await feesFor("verify_delivery", [listingId]);
      return client.writeContract({ address: contractAddress, functionName: "verify_delivery", args: [listingId], value: 0n, fees });
    },
  };
}
