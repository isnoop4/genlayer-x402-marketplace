// Ticket request against a Gen402 gateway.
//
// 1. Make a secret and its commitment (nothing leaves this machine):
//      node gateway/client.mjs new-secret
//    -> prints the secret (keep it private) and the commitment to put on-chain
//       with reserve_calls(<listing id>, <commitment>) from the buyer account.
// 2. After reserve_calls is FINALIZED and you know the ticket id:
//      TICKET_SECRET=0x<secret> node gateway/client.mjs <gateway url> <listing id> <ticket id>
//    The secret is read from the environment only and sent to the gateway
//    you name, in the X-Ticket-Secret header, for this one request.
import { createHash, randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";

export function newSecret() {
  const secret = "0x" + randomBytes(32).toString("hex");
  return { secret, commitment: commitmentOf(secret) };
}

export function commitmentOf(secretHex) {
  return createHash("sha256").update(Buffer.from(String(secretHex).replace(/^0x/i, ""), "hex")).digest("hex");
}

export async function ticketRequest(baseUrl, listingId, ticketId, secret) {
  const r = await fetch(`${baseUrl}/data/${listingId}`, {
    headers: { "X-Ticket": String(ticketId), "X-Ticket-Secret": secret },
  });
  return {
    status: r.status,
    reason: r.headers.get("x-gen402-reason"),
    consumption: r.headers.get("x-gen402-consumption"),
    callsLeft: r.headers.get("x-gen402-calls-left"),
    buyer: r.headers.get("x-gen402-buyer"),
    body: await r.text(),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args[0] === "new-secret") {
    const s = newSecret();
    console.log(`secret (keep private): ${s.secret}`);
    console.log(`commitment (public, goes on-chain): ${s.commitment}`);
    process.exit(0);
  }
  const [base = "http://localhost:8787", idArg = "1", ticketArg = ""] = args;
  const secret = (process.env.TICKET_SECRET || "").trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(secret)) { console.error("TICKET_SECRET env must be 0x + 64 hex"); process.exit(2); }
  if (!/^[1-9][0-9]*$/.test(ticketArg)) { console.error("usage: node gateway/client.mjs <gateway url> <listing id> <ticket id>"); process.exit(2); }
  const out = await ticketRequest(base.replace(/\/$/, ""), Number(idArg), Number(ticketArg), secret);
  console.log(`listing #${Number(idArg)} · ticket #${ticketArg} · HTTP ${out.status}`);
  if (out.reason) console.log(`reason: ${out.reason}`);
  if (out.consumption) console.log(`consumption tx: ${out.consumption}`);
  console.log(out.body.slice(0, 2000));
}
