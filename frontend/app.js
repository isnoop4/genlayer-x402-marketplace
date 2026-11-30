// Gen402 gateway page. All listing / verdict text is rendered by
// Gen402Render (docs/render.js) with textContent only.
(function () {
  "use strict";
  var R = window.Gen402Render;
  var out = document.getElementById("out");

  function show(label, status, value) {
    var body = typeof value === "string" ? value.slice(0, 4000) : JSON.stringify(value, null, 2);
    out.textContent = label + " — HTTP " + status + "\n" + body;
  }
  async function readBody(r) {
    var t = await r.text();
    try { return JSON.parse(t); } catch (e) { return t; }
  }
  function reason(r) {
    var why = r.headers.get("X-Gen402-Reason");
    return why ? "\nreason: " + why : "";
  }
  function hex(bytes) {
    return Array.prototype.map.call(bytes, function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
  }

  // The secret is made in this browser tab and is never sent anywhere until
  // you press "Request with ticket". Only its sha256 goes on-chain.
  async function makeSecret() {
    var bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    var digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    document.getElementById("secret").value = "0x" + hex(bytes);
    document.getElementById("commitment").value = hex(digest);
    out.textContent = "New secret made in this tab. Put the commitment on-chain from the buyer account:\n"
      + "  reserve_calls(<listing id>, \"" + hex(digest) + "\")\n"
      + "Wait for FINALIZED, note the ticket id it returns, then press \"Request with ticket\".";
  }

  async function reqNoTicket(id) {
    var r = await fetch("/data/" + id);
    show("GET /data/" + id + " (no ticket)" + reason(r), r.status, await readBody(r));
  }

  async function reqTxOnly(id) {
    var tx = document.getElementById("tx").value.trim();
    var buyer = document.getElementById("buyer").value.trim();
    var r = await fetch("/data/" + id, { headers: { "X-Payment": tx, "X-Buyer": buyer } });
    show("GET /data/" + id + " (tx hash + address only)" + reason(r), r.status, await readBody(r));
  }

  async function reqWithTicket(id) {
    var ticket = document.getElementById("ticket").value.trim();
    var secret = document.getElementById("secret").value.trim();
    if (!/^[1-9][0-9]*$/.test(ticket) || !/^(0x)?[0-9a-fA-F]{64}$/.test(secret)) {
      out.textContent = "Fill in the ticket id (a number) and the ticket secret (0x + 64 hex) first.";
      return;
    }
    try {
      out.textContent = "Ticket sent. The gateway now consumes it on-chain and waits for FINALIZED before it releases the data (this takes a while)…";
      var r = await fetch("/data/" + id, { headers: { "X-Ticket": ticket, "X-Ticket-Secret": secret } });
      var used = r.headers.get("X-Gen402-Consumption");
      show("GET /data/" + id + " (ticket #" + ticket + ")" + reason(r) + (used ? "\nconsumption tx: " + used : ""), r.status, await readBody(r));
    } catch (e) {
      out.textContent = "Stopped: " + (e && e.message ? e.message : String(e));
    }
  }

  async function load() {
    document.getElementById("make-secret").addEventListener("click", function () {
      makeSecret().catch(function (e) { out.textContent = "Could not make a secret: " + (e && e.message ? e.message : String(e)); });
    });
    var r = await fetch("/listings");
    var j = await r.json();
    R.renderMeta(document, document.getElementById("meta"), j);
    R.renderListings(document, document.getElementById("listings"), j.listings, [
      { label: "Request without ticket", onClick: reqNoTicket },
      { label: "Request with ticket", onClick: reqWithTicket },
      { label: "Send tx hash only", onClick: reqTxOnly },
    ]);
  }
  load().catch(function (e) { out.textContent = "Could not load listings: " + (e && e.message ? e.message : String(e)); });
})();
