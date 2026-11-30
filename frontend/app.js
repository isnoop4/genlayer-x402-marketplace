// Gen402 gateway page. All listing / verdict text is rendered by
// Gen402Render (docs/render.js) with textContent only. No inline script:
// the gateway serves this page with script-src 'self'.
(function () {
  "use strict";
  var R = window.Gen402Render;
  var out = document.getElementById("out");
  var outLabel = document.getElementById("out-label");
  var field = function (id) { return document.getElementById(id).value.trim(); };

  function say(label, body) {
    outLabel.textContent = label;
    out.textContent = body;
    document.getElementById("console").scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
  function show(label, status, value) {
    var body = typeof value === "string" ? value.slice(0, 4000) : JSON.stringify(value, null, 2);
    say("HTTP " + status, label + " — HTTP " + status + "\n" + body);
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
  function stopped(e) { say("Stopped", "Stopped: " + (e && e.message ? e.message : String(e))); }

  // The secret is made in this browser tab and is never sent anywhere until
  // you press "Request with ticket". Only its sha256 goes on-chain.
  async function makeSecret() {
    var bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    var digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    document.getElementById("secret").value = "0x" + hex(bytes);
    document.getElementById("commitment").value = hex(digest);
    say("New secret", "New secret made in this tab. Put the commitment on-chain from the buyer account:\n"
      + "  reserve_calls(<listing id>, \"" + hex(digest) + "\")\n"
      + "Wait for FINALIZED, note the ticket id it returns, then press \"Request with ticket\".");
  }

  // Public ticket state from the gateway (GET /ticket/:id). No secret is sent.
  async function checkTicket() {
    var ticket = field("ticket");
    if (!/^[1-9][0-9]{0,17}$/.test(ticket)) return say("Ticket state", "Fill in the ticket id (a number) first.");
    try {
      var r = await fetch("/ticket/" + ticket);
      show("GET /ticket/" + ticket + " (public state, no secret sent)", r.status, await readBody(r));
    } catch (e) { stopped(e); }
  }

  async function reqNoTicket(id) {
    try {
      var r = await fetch("/data/" + id);
      show("GET /data/" + id + " (no ticket)" + reason(r), r.status, await readBody(r));
    } catch (e) { stopped(e); }
  }

  async function reqTxOnly(id) {
    try {
      var r = await fetch("/data/" + id, { headers: { "X-Payment": field("tx"), "X-Buyer": field("buyer") } });
      show("GET /data/" + id + " (tx hash + address only)" + reason(r), r.status, await readBody(r));
    } catch (e) { stopped(e); }
  }

  async function reqWithTicket(id) {
    var ticket = field("ticket");
    var secret = field("secret");
    if (!/^[1-9][0-9]*$/.test(ticket) || !/^(0x)?[0-9a-fA-F]{64}$/.test(secret)) {
      return say("Ticket needed", "Fill in the ticket id (a number) and the ticket secret (0x + 64 hex) first.");
    }
    try {
      say("Waiting for FINALIZED…", "Ticket sent. The gateway now consumes it on-chain and waits for FINALIZED before it releases the data (this takes a while)…");
      var r = await fetch("/data/" + id, { headers: { "X-Ticket": ticket, "X-Ticket-Secret": secret } });
      var used = r.headers.get("X-Gen402-Consumption");
      show("GET /data/" + id + " (ticket #" + ticket + ")" + reason(r) + (used ? "\nconsumption tx: " + used : ""), r.status, await readBody(r));
    } catch (e) { stopped(e); }
  }

  async function load() {
    document.getElementById("make-secret").addEventListener("click", function () {
      makeSecret().catch(function (e) { say("Stopped", "Could not make a secret: " + (e && e.message ? e.message : String(e))); });
    });
    document.getElementById("check-ticket").addEventListener("click", checkTicket);
    R.renderState(document, document.getElementById("listings"), "loading", "Loading the listings…");
    var r = await fetch("/listings");
    if (!r.ok) throw new Error("HTTP " + r.status);
    var j = await r.json();
    R.renderMeta(document, document.getElementById("meta"), j);
    if (!Array.isArray(j.listings) || !j.listings.length) {
      return R.renderState(document, document.getElementById("listings"), "empty", "The contract has no listing yet.");
    }
    R.renderListings(document, document.getElementById("listings"), j.listings, [
      { label: "Request with ticket", onClick: reqWithTicket },
      { label: "Request without ticket", onClick: reqNoTicket },
      { label: "Send tx hash only", onClick: reqTxOnly },
    ]);
  }
  load().catch(function (e) {
    var why = e && e.message ? e.message : String(e);
    document.getElementById("meta").textContent = "Gateway not reachable.";
    R.renderState(document, document.getElementById("listings"), "error", "Could not load the listings (" + why.slice(0, 120) + "). Reload to try again.");
  });
})();
