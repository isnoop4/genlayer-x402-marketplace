// Gen402 — safe rendering of listing and verdict text.
//
// Everything a seller or a validator's LLM wrote (title, description, source
// URL, verdict reason, …) is UNTRUSTED. This file is the only place the pages
// turn that text into DOM, and it does so with createElement + textContent
// only: no innerHTML, no HTML strings, no inline event handlers. Links are
// created only for http(s) URLs.
//
// Classic script on purpose (works from file://, GitHub Pages and the
// gateway): it defines globalThis.Gen402Render. Node tests import it for the
// same global (tests/render.test.mjs).
(function (root) {
  "use strict";

  var MODEL_NAMES = ["paywall", "metered", "subscription"];
  var VERDICT_CLASS = { MATCH: "", MISMATCH: "mismatch", UNREACHABLE: "unreach" };

  function text(value, max) {
    var s = value === null || value === undefined ? "" : String(value);
    return max && s.length > max ? s.slice(0, max) + "…" : s;
  }

  // Returns a normalised http(s) URL string, or null for anything else
  // (javascript:, data:, vbscript:, relative paths, garbage).
  function safeHttpUrl(value) {
    if (typeof value !== "string") return null;
    var u;
    try { u = new URL(value.trim()); } catch (e) { return null; }
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.href;
  }

  function el(doc, tag, className, content) {
    var node = doc.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined && content !== null) node.textContent = text(content);
    return node;
  }

  function link(doc, href, label) {
    var safe = safeHttpUrl(href);
    if (!safe) return el(doc, "span", "", label);
    var a = el(doc, "a", "", label);
    a.setAttribute("href", safe);
    a.setAttribute("target", "_blank");
    a.setAttribute("rel", "noopener noreferrer");
    return a;
  }

  // Only a known verdict word reaches the page as a verdict; anything else is
  // shown as UNKNOWN. The confidence is forced to an integer 0-100.
  function normaliseVerdict(v) {
    if (!v || typeof v !== "object") return null;
    var word = text(v.verdict).trim().toUpperCase();
    var known = Object.prototype.hasOwnProperty.call(VERDICT_CLASS, word);
    var conf = Number(v.confidence);
    conf = Number.isFinite(conf) ? Math.max(0, Math.min(100, Math.round(conf))) : null;
    return {
      word: known ? word : "UNKNOWN",
      cls: known ? VERDICT_CLASS[word] : "unreach",
      confidence: conf,
      reason: text(v.reason, 400),
    };
  }

  function modelName(listing) {
    var idx = Number(listing.model);
    if (Number.isInteger(idx) && idx >= 0 && idx < MODEL_NAMES.length) return MODEL_NAMES[idx];
    return "unknown";
  }

  function priceText(listing) {
    if (listing.price_human) return text(listing.price_human, 120);
    var wei = text(listing.price_wei);
    if (!/^\d{1,40}$/.test(wei)) return "price unavailable";
    var padded = wei.padStart(19, "0");
    var whole = padded.slice(0, -18).replace(/^0+(?=\d)/, "");
    var frac = padded.slice(-18).replace(/0+$/, "");
    var gen = whole + (frac ? "." + frac : "") + " GEN";
    var idx = Number(listing.model);
    if (idx === 1) return gen + " per credit (1 credit = 1 call)";
    if (idx === 2) return gen + " per bundle of 30 calls";
    return gen + ", one-time, permanent access";
  }

  // actions: [{ label, onClick(listingId) }]
  function renderListingCard(doc, listing, actions) {
    var id = Number(listing.id);
    var card = el(doc, "div", "card");

    var head = el(doc, "div", "head-row");
    head.appendChild(el(doc, "h3", "", "#" + (Number.isInteger(id) ? id : "?") + " " + text(listing.title, 160)));
    var v = normaliseVerdict(listing.verdict);
    if (v) {
      head.appendChild(el(doc, "span", "stamp" + (v.cls ? " " + v.cls : ""),
        v.word + (v.confidence === null ? "" : " · " + v.confidence + "%")));
    }
    card.appendChild(head);

    card.appendChild(el(doc, "p", "", text(listing.description, 800)));

    var price = el(doc, "p");
    price.appendChild(el(doc, "span", "badge", modelName(listing)));
    price.appendChild(doc.createTextNode(" "));
    price.appendChild(el(doc, "b", "", priceText(listing)));
    card.appendChild(price);

    var src = el(doc, "p");
    var srcSmall = el(doc, "small", "", "Source: ");
    srcSmall.appendChild(link(doc, listing.data_url, text(listing.data_url, 300)));
    src.appendChild(srcSmall);
    card.appendChild(src);

    var note = el(doc, "p");
    note.appendChild(el(doc, "small", "", v
      ? "Last AI verdict: " + v.reason
      : "No delivery verdict yet — anyone can call verify_delivery() on-chain."));
    card.appendChild(note);

    // The buttons sit in one class-less row so the page can lay them out
    // (first button = primary action). Still addEventListener only.
    if (actions && actions.length) {
      var row = el(doc, "div");
      actions.forEach(function (action) {
        var button = el(doc, "button", "", action.label);
        button.setAttribute("type", "button");
        button.addEventListener("click", function () { action.onClick(id); });
        row.appendChild(button);
      });
      card.appendChild(row);
    }
    return card;
  }

  function renderListings(doc, container, listings, actions) {
    while (container.firstChild) container.removeChild(container.firstChild);
    (Array.isArray(listings) ? listings : []).forEach(function (l) {
      if (l && typeof l === "object") container.appendChild(renderListingCard(doc, l, actions));
    });
  }

  // "Contract: <link> · chain N · …" line of the gateway page.
  function renderMeta(doc, container, info) {
    while (container.firstChild) container.removeChild(container.firstChild);
    container.appendChild(doc.createTextNode("Contract: "));
    var address = text(info && info.contract);
    if (/^0x[0-9a-fA-F]{40}$/.test(address)) {
      container.appendChild(link(doc, "https://explorer-studio.genlayer.com/address/" + address, address));
    } else {
      container.appendChild(el(doc, "b", "", "not configured — DEMO mode"));
    }
    var chain = Number(info && info.chainId);
    container.appendChild(doc.createTextNode(" · chain " + (Number.isInteger(chain) ? chain : "?")
      + (info && info.demoMode ? " · demo mode" : "")
      + (info && (info.ticketsEnabled === false || info.meteredEnabled === false) && !info.demoMode ? " · data requests refused (gateway has no key)" : "")));
  }

  // ---------------------------------------------------------------------
  // Views of the milestone-1 page: stats, escrow, purchases, tickets and the
  // recorded on-chain activity. Same rules as above: createElement +
  // textContent only, class names only from the fixed tables below (never
  // from data), links only through link().
  // ---------------------------------------------------------------------
  var EXPLORER = "https://explorer-studio.genlayer.com";
  var PURCHASE_STATE = { HELD: "pill hold", RELEASED: "pill ok", REFUNDED: "pill warn" };
  var TICKET_STATE = { OPEN: "pill hold", CONSUMED: "pill ok", RELEASED: "pill mute" };
  var STATE_KIND = { loading: "state loading", empty: "state empty", error: "state error" };

  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }

  // wei (number, string or bigint-like string) -> "1.3 GEN"; anything else -> "—".
  function genText(wei) {
    var s = text(wei).trim();
    if (!/^\d{1,40}$/.test(s)) return "—";
    var padded = s.padStart(19, "0");
    var whole = padded.slice(0, -18).replace(/^0+(?=\d)/, "");
    var frac = padded.slice(-18).replace(/0+$/, "").slice(0, 6);
    return whole + (frac ? "." + frac : "") + " GEN";
  }

  // Sum of two wei amounts as a decimal string ("" if either is not a whole number).
  function addWei(a, b) {
    var x = text(a).trim(), y = text(b).trim();
    if (!/^\d{1,40}$/.test(x) || !/^\d{1,40}$/.test(y)) return "";
    try { return (BigInt(x) + BigInt(y)).toString(); } catch (e) { return ""; }
  }

  function hexBody(value, length) {
    var s = text(value).trim().replace(/^0x/i, "");
    return new RegExp("^[0-9a-fA-F]{" + length + "}$").test(s) ? s : null;
  }

  function shortHex(value, head, tail) {
    var s = text(value).trim();
    var body = s.replace(/^0x/i, "");
    if (!/^[0-9a-fA-F]+$/.test(body)) return text(s, 24);
    head = head || 6; tail = tail || 4;
    if (body.length <= head + tail) return "0x" + body;
    return "0x" + body.slice(0, head) + "…" + body.slice(-tail);
  }

  function addressLink(doc, value) {
    var body = hexBody(value, 40);
    if (!body) return el(doc, "span", "mono", text(value, 24) || "—");
    var a = link(doc, EXPLORER + "/address/0x" + body, shortHex(body, 6, 4));
    a.className = "mono";
    return a;
  }

  function txLink(doc, value) {
    var body = hexBody(value, 64);
    if (!body) return null;
    var a = link(doc, EXPLORER + "/tx/0x" + body, shortHex(body, 8, 6));
    a.className = "mono";
    return a;
  }

  function timeText(seconds) {
    var n = Number(seconds);
    if (!Number.isFinite(n) || n <= 0 || n > 4102444800) return "—";
    return new Date(n * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  }

  function durationText(seconds) {
    var n = Number(seconds);
    if (!Number.isFinite(n) || n <= 0) return "—";
    if (n % 86400 === 0) return (n / 86400) * 24 + " hours";
    if (n >= 3600) return Math.round(n / 360) / 10 + " hours";
    if (n >= 60) return Math.round(n / 60) + " minutes";
    return Math.round(n) + " seconds";
  }

  function pill(doc, table, word) {
    var key = text(word).trim().toUpperCase();
    var known = Object.prototype.hasOwnProperty.call(table, key);
    return el(doc, "span", known ? table[key] : "pill mute", known ? key : "UNKNOWN");
  }

  function listingLabel(titles, id) {
    var n = Number(id);
    var title = titles && Number.isInteger(n) ? titles[n] : null;
    return "#" + (Number.isInteger(n) ? n : "?") + (title ? " " + text(title, 60) : "");
  }

  // kind: "loading" | "empty" | "error"
  function renderState(doc, container, kind, message) {
    clear(container);
    var cls = Object.prototype.hasOwnProperty.call(STATE_KIND, kind) ? STATE_KIND[kind] : STATE_KIND.empty;
    container.appendChild(el(doc, "p", cls, text(message, 300)));
  }

  // items: [{ label, value, hint }]
  function renderStats(doc, container, items) {
    clear(container);
    (Array.isArray(items) ? items : []).forEach(function (item) {
      var tile = el(doc, "div", "tile");
      tile.appendChild(el(doc, "span", "tile-label", text(item.label, 40)));
      tile.appendChild(el(doc, "b", "tile-value", text(item.value, 24)));
      if (item.hint) tile.appendChild(el(doc, "small", "tile-hint", text(item.hint, 80)));
      container.appendChild(tile);
    });
  }

  function share(part, total) {
    var p = Number(part), t = Number(total);
    if (!Number.isFinite(p) || !Number.isFinite(t) || t <= 0 || p <= 0) return 0;
    return Math.max(0, Math.min(100, Math.round((p / t) * 1000) / 10));
  }

  // sellers: [{ seller: "<hex>", escrow: <seller_escrow JSON> }]
  function renderEscrow(doc, container, sellers) {
    clear(container);
    var list = (Array.isArray(sellers) ? sellers : []).filter(function (s) { return s && s.escrow && typeof s.escrow === "object"; });
    if (!list.length) return renderState(doc, container, "empty", "No seller has a payment in escrow yet.");
    list.forEach(function (s) {
      var e = s.escrow;
      var card = el(doc, "div", "escrow");
      var head = el(doc, "div", "escrow-head");
      var who = el(doc, "span", "escrow-who", "Seller ");
      who.appendChild(addressLink(doc, s.seller));
      head.appendChild(who);
      head.appendChild(el(doc, "span", "escrow-count", (Number(e.open_purchases) || 0) + " open purchase" + (Number(e.open_purchases) === 1 ? "" : "s")));
      card.appendChild(head);

      var total = el(doc, "p", "escrow-total");
      total.appendChild(el(doc, "b", "", genText(addWei(e.held, e.available))));
      // The space is its own text node, so it survives copying and text extraction.
      total.appendChild(doc.createTextNode(" "));
      total.appendChild(el(doc, "span", "", "owed to the seller"));
      card.appendChild(total);

      var parts = [
        { cls: "seg ok", key: "leg ok", label: "Withdrawable now", value: e.withdrawable_now },
        { cls: "seg hold", key: "leg hold", label: "Inside the dispute window", value: e.inside_window },
        { cls: "seg bad", key: "leg bad", label: "Frozen by a bad verdict", value: e.frozen_by_verdict },
      ];
      var sum = parts.reduce(function (acc, p) { return acc + (Number(p.value) || 0); }, 0);
      var bar = el(doc, "div", "bar");
      parts.forEach(function (p) {
        var width = share(p.value, sum);
        if (width <= 0) return;
        var seg = el(doc, "span", p.cls);
        seg.style.width = width + "%";
        bar.appendChild(seg);
      });
      card.appendChild(bar);

      var legend = el(doc, "div", "legend");
      parts.forEach(function (p) {
        var row = el(doc, "div", p.key);
        row.appendChild(el(doc, "span", "", p.label));
        row.appendChild(el(doc, "b", "", genText(p.value)));
        legend.appendChild(row);
      });
      card.appendChild(legend);

      var next = Number(e.next_release_at);
      card.appendChild(el(doc, "small", "escrow-foot", next > 0
        ? "Next release without a verdict: " + timeText(next)
        : "Nothing is waiting for the dispute window."));
      container.appendChild(card);
    });
  }

  // purchases: [<get_purchase JSON>], titles: { listingId: title }
  function renderPurchases(doc, container, purchases, titles) {
    clear(container);
    var list = (Array.isArray(purchases) ? purchases : []).filter(function (p) { return p && typeof p === "object"; });
    if (!list.length) return renderState(doc, container, "empty", "No purchase yet.");
    list.forEach(function (p) {
      var row = el(doc, "div", "row");
      var main = el(doc, "div", "row-main");
      main.appendChild(el(doc, "b", "row-id", "Purchase #" + (Number.isInteger(Number(p.id)) ? Number(p.id) : "?")));
      main.appendChild(el(doc, "span", "row-title", listingLabel(titles, p.listing_id)));
      row.appendChild(main);

      var units = Number(p.units), used = Number(p.used);
      var facts = el(doc, "div", "row-facts");
      facts.appendChild(el(doc, "span", "", genText(p.amount) + " paid"));
      facts.appendChild(el(doc, "span", "", units > 0
        ? (Number.isFinite(used) ? used : 0) + " of " + units + " calls used"
        : "permanent access"));
      var buyer = el(doc, "span", "", "buyer ");
      buyer.appendChild(addressLink(doc, p.buyer));
      facts.appendChild(buyer);
      row.appendChild(facts);

      var side = el(doc, "div", "row-side");
      side.appendChild(pill(doc, PURCHASE_STATE, p.state));
      var refunded = text(p.refunded).trim();
      if (/^\d{1,40}$/.test(refunded) && !/^0+$/.test(refunded)) {
        side.appendChild(el(doc, "small", "", genText(refunded) + " refunded (unused part)"));
      }
      row.appendChild(side);
      container.appendChild(row);
    });
  }

  // tickets: [<get_ticket JSON>], titles: { listingId: title }
  function renderTickets(doc, container, tickets, titles) {
    clear(container);
    var list = (Array.isArray(tickets) ? tickets : []).filter(function (t) { return t && typeof t === "object"; });
    if (!list.length) return renderState(doc, container, "empty", "No call has been reserved yet.");
    list.forEach(function (t) {
      var row = el(doc, "div", "row");
      var main = el(doc, "div", "row-main");
      main.appendChild(el(doc, "b", "row-id", "Ticket #" + (Number.isInteger(Number(t.id)) ? Number(t.id) : "?")));
      main.appendChild(el(doc, "span", "row-title", listingLabel(titles, t.listing_id)));
      row.appendChild(main);

      var facts = el(doc, "div", "row-facts");
      facts.appendChild(el(doc, "span", "", t.metered === true ? "1 call taken from credits" : "free ticket (permanent access)"));
      var buyer = el(doc, "span", "", "buyer ");
      buyer.appendChild(addressLink(doc, t.buyer));
      facts.appendChild(buyer);
      facts.appendChild(el(doc, "span", "", "reserved " + timeText(t.at)));
      row.appendChild(facts);

      var side = el(doc, "div", "row-side");
      side.appendChild(pill(doc, TICKET_STATE, t.state));
      var open = text(t.state).trim().toUpperCase() === "OPEN";
      if (open) side.appendChild(el(doc, "small", "", t.usable === true ? "usable once" : "voided by a refund"));
      row.appendChild(side);
      container.appendChild(row);
    });
  }

  // A list that shows the first `limit` rows and folds the rest into a
  // native <details> (no script needed to open it).
  function foldedList(doc, container, tag, cls, rows, limit, noun) {
    var max = Number.isInteger(limit) && limit > 0 ? limit : rows.length;
    var first = el(doc, tag, cls);
    rows.slice(0, max).forEach(function (row) { first.appendChild(row); });
    container.appendChild(first);
    if (rows.length <= max) return;
    var more = el(doc, "details", "more");
    var hidden = rows.length - max;
    var summary = el(doc, "summary", "", "Show " + hidden + " more " + noun);
    more.appendChild(summary);
    // The label follows the open state.
    more.addEventListener("toggle", function () {
      summary.textContent = more.open ? "Show fewer " + noun : "Show " + hidden + " more " + noun;
    });
    var rest = el(doc, tag, cls);
    rows.slice(max).forEach(function (row) { rest.appendChild(row); });
    more.appendChild(rest);
    container.appendChild(more);
  }

  // items: [{ label, tx, status, execution, refused }] (recorded, see tools/build-recorded.mjs)
  function renderActivity(doc, container, items, limit) {
    clear(container);
    var list = (Array.isArray(items) ? items : []).filter(function (i) { return i && typeof i === "object"; });
    if (!list.length) return renderState(doc, container, "empty", "No recorded transaction.");
    var rows = list.map(function (item) {
      var refused = item.refused === true;
      var failed = !refused && text(item.execution) === "FINISHED_WITH_ERROR";
      var li = el(doc, "li", refused ? "ev refused" : failed ? "ev failed" : "ev ok");
      li.appendChild(el(doc, "span", "ev-label", text(item.label, 160)));
      var meta = el(doc, "span", "ev-meta");
      meta.appendChild(el(doc, "span", refused ? "pill warn" : failed ? "pill bad" : "pill ok",
        refused ? "REFUSED, AS EXPECTED" : failed ? "FAILED" : text(item.status, 20).toUpperCase() === "FINALIZED" ? "FINALIZED" : "SENT"));
      var a = txLink(doc, item.tx);
      if (a) meta.appendChild(a);
      li.appendChild(meta);
      return li;
    });
    foldedList(doc, container, "ol", "timeline", rows, limit, "transactions");
  }

  // checks: [{ name, expect, pass, http }]
  function renderChecks(doc, container, checks, limit) {
    clear(container);
    var list = (Array.isArray(checks) ? checks : []).filter(function (c) { return c && typeof c === "object"; });
    if (!list.length) return renderState(doc, container, "empty", "No recorded check.");
    var rows = list.map(function (c) {
      var li = el(doc, "li", c.pass === true ? "check pass" : "check fail");
      var body = el(doc, "div", "check-body");
      body.appendChild(el(doc, "b", "", text(c.name, 160)));
      if (c.expect) body.appendChild(el(doc, "small", "", text(c.expect, 200)));
      li.appendChild(body);
      var http = Number(c.http);
      li.appendChild(el(doc, "span", "pill mute", Number.isInteger(http) && http >= 100 && http <= 599
        ? "HTTP " + http : c.pass === true ? "PASS" : "FAIL"));
      return li;
    });
    foldedList(doc, container, "ul", "checks", rows, limit, "checks");
  }

  root.Gen402Render = {
    safeHttpUrl: safeHttpUrl,
    normaliseVerdict: normaliseVerdict,
    priceText: priceText,
    renderListingCard: renderListingCard,
    renderListings: renderListings,
    renderMeta: renderMeta,
    genText: genText,
    shortHex: shortHex,
    timeText: timeText,
    durationText: durationText,
    renderState: renderState,
    renderStats: renderStats,
    renderEscrow: renderEscrow,
    renderPurchases: renderPurchases,
    renderTickets: renderTickets,
    renderActivity: renderActivity,
    renderChecks: renderChecks,
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
