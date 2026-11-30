# Gen402 — x402 Data Marketplace on GenLayer

**One Intelligent Contract, three pricing models, zero middlemen.**

Gen402 is a paid-data marketplace on GenLayer studionet (chain 61999).
Sellers list a data product (a public JSON/API URL + a price). Buyers pay
the contract in GEN. A gateway speaks x402 (HTTP 402 Payment Required):
no ticket → `402` with a machine-readable price; pay on-chain, reserve a
call on-chain, present the ticket → `200` with the data, released only
after the contract has consumed that ticket and the transaction is
finalized.

What makes it a GenLayer project — not just a paywall — is
`verify_delivery()`: the contract itself fetches the listing's `data_url`
and the validators' LLMs judge whether the fetched content matches the
listing description. The verdict (`MATCH` / `MISMATCH` / `UNREACHABLE`) is
stored on-chain after consensus on the verdict field, and it drives the
money: payments sit in escrow, a `MATCH` releases them to the seller, a
`MISMATCH` / `UNREACHABLE` freezes them so the buyer can take back the
unused portion. No dispute court, no human moderator, no off-chain
facilitator holding funds.

## What changed in Milestone 1

1. **Escrow with a dispute window.** Every payment is a purchase held by
   the contract. The seller can withdraw it only after the dispute window
   (24 hours on this deployment) or once the listing has a `MATCH` verdict
   recorded at or after the purchase. While the latest verdict is
   `MISMATCH` / `UNREACHABLE` the purchase is frozen, so a seller can no
   longer defeat a refund by withdrawing first.
2. **On-chain call tickets.** The buyer calls
   `reserve_calls(listing, commitments)` from their own account, where each
   commitment is `sha256(secret)`. The contract deducts the calls and
   creates one single-use ticket per commitment. The gateway reads the
   ticket from **finalized** state, calls `consume_ticket(ticket, secret)`,
   and releases data only after that is finalized. The contract checks the
   secret and the ticket state itself, so proof of buyer control and replay
   protection live in contract state — not in gateway memory. A restarted
   or second gateway cannot be replayed against.
3. **Refund of the unused portion only.** `request_refund` returns the
   price of calls not yet delivered (credits left + reserved tickets).
   Delivered calls stay paid to the seller; open tickets are voided.
4. **Housekeeping.** All scripts are fee-aware (genlayer-js 2.2.0) and pass
   address arguments as `CalldataAddress`.

## Live demo (GitHub Pages)

- **Site:** https://isnoop4.github.io/genlayer-x402-marketplace/
- `docs/index.html` is a standalone static page. On load it reads the listings and AI verdicts from the live contract (read-only, throwaway in-memory account, no wallet) and falls back to recorded values if that read fails; the status line says which. It also shows the exact HTTP 402 body, built in the browser. Serving paid data needs the gateway running (see below), because Pages cannot run a backend.

## Live deployment (studionet, chain 61999)

| | |
|---|---|
| Contract (Milestone 1) | [`0x08D144F944fB505830BB68eE408d168e92579A3F`](https://explorer-studio.genlayer.com/address/0x08D144F944fB505830BB68eE408d168e92579A3F) |
| Deployer / owner / seller of listings 1–3 | `0xfD7d408f5Cc0A4d507bDc41c48B4A00A8C9Fc399` |
| Deploy tx | `0x8d5efa3c67c754fd5598b3801e32b08e12e505084eb13821b035dc67cb1452d3` — FINALIZED / MAJORITY_AGREE |
| Dispute window | 86400 s (24 h) |
| `create_listing` #1 | `0x35c370ad75ca562ccb34065a84d8a5029ef6229253d70a1f675040f99470832c` — FINALIZED |
| `create_listing` #2 | `0xac179f3c9c7aa7e4afdbca0823ea3cc26d7e163a1a674e6ecf35921bb7f77022` — FINALIZED |
| `create_listing` #3 | `0x9fb4212c19ac1aad514ed58a01348d9126cf07bfd16bcd21b1b689f3b24190b6` — FINALIZED |
| Deployed | 2026-11-30 |

Full record: [`deployment.json`](deployment.json).

**Superseded:** the first contract `0x3B0850628992B0F322D1Af7196a9337AdF7655B4` (gateway v2, instant seller
withdraw, gateway-side proof and replay state) is superseded by the
contract above. It is left untouched on studionet; its live-run records
are kept in `live-check-partial.json`, `live-check-2026-11-28.json` and
`live-check-2026-11-28-complete.json`.

## The listings

| # | Title | Model | Price | Source (public, re-fetchable by validators) |
|---|-------|-------|-------|----------------------------------------------|
| 1 | BTC Price Snapshot | 0 paywall | 1 GEN once, permanent | CoinGecko simple price API |
| 2 | Jakarta Weather Now | 1 metered | 0.1 GEN per credit | Open-Meteo forecast API |
| 3 | Top Crypto Market Brief | 2 subscription | 2 GEN per 30-call bundle | CoinGecko markets API (BTC+ETH) |
| 4 | Gold Spot Price in IDR | 1 metered | 0.1 GEN per credit | **deliberately wrong** (an Open-Meteo weather URL) |

Prices are `u256` wei (1 GEN = 10¹⁸ wei). Listings 1–3 use public APIs
with no API key, so any validator can re-fetch them. Listing #4 was
created by a throwaway second seller during the live check to prove the
MISMATCH → freeze → partial-refund path; it carries a MISMATCH verdict
on-chain and stays on the contract as that evidence.

## Paid-request rules

| Request | Answer |
|---|---|
| no ticket | `402` + x402 price body |
| a transaction hash and/or an address, no ticket | `402` — public values prove nothing |
| ticket id with a wrong secret | `401`, ticket stays OPEN |
| ticket unknown, not finalized, or reserved for another listing | `401` |
| ticket released by the buyer | `401` |
| ticket voided by a refund | `402` |
| ticket already consumed | `401` (replay) |
| valid ticket, gateway has no key | `503`, ticket stays OPEN, no data |
| valid ticket, seller's URL fails or is not a public http(s) URL | `502`, ticket **not** consumed |
| valid ticket, `consume_ticket` rejected by the contract | `401`, no data |
| valid ticket, `consume_ticket` fails or is not finalized | `502`, no data |
| valid ticket, `consume_ticket` FINALIZED | `200` + data |

One ticket is one call. Paywall-once and subscription buyers reserve the
same way: a paywall ticket is free and unlimited, a subscription ticket
takes one of the 30 bundle calls. Simultaneous requests on one ticket are
serialised by the gateway and, independently of the gateway, only one
`consume_ticket` can ever succeed on-chain.

## Tests

| Suite | Command | Result |
|---|---|---|
| Contract lint | `npm run lint` | pass, 24 methods (14 view, 10 write) |
| Contract (gltest direct mode) | `npm run test:contract` | 21 passed |
| Gateway, server, rendering | `npm test` | 42 passed, 0 failed |

Focused contract tests: withdraw blocked inside the window; refund
succeeds after the seller tries to withdraw; ticket replay rejected;
ticket of another buyer rejected; cannot consume more than reserved;
partial refund amount correct. Gateway tests add: concurrent requests on
one ticket serve once; no data when consumption fails or is not
finalized; injected markup in listing text is rendered as text.

### Live run on studionet (2026-11-30): 20 of 20 checks pass

`deploy/live-check.mjs` ran once against the contract above with a real
gateway process and four throwaway accounts (gateway `0x2b305BD6Ca3AD70343d56721682A974F1c4ceaA4`,
buyer `0x7a425fe5eCF4121FcF0Dc21d2ED5Ef21c57C0dCC`, attacker `0x64420DB8e225ca286a8663EE0C25488b0A35D481`,
second seller `0xeD5ca52f01fdD43B1EEf5Fe0A082f18a1C1a75b5`). Every transaction below is FINALIZED /
MAJORITY_AGREE. Full record: [`live-check-results.json`](live-check-results.json)
(public data only).

Setup transactions:

| Step | Tx |
|---|---|
| set_gateway (owner) | `0x04dd67965630836175adb96db1e931bff8dfc56ebbba1776bdfec766171de08a` |
| create_listing #4 (second seller, wrong source on purpose) | `0xdd80e21d5457a51bf4197e2c084538d3fbf940caca55e39eca150a7c025230e2` |
| buy_access(1) 1 GEN (buyer) | `0x4967039effa90deaedcc6e63c2fc464b23f3aee8556d7fc997c26a961bcf7751` |
| buy_credits(2, 3) 0.3 GEN (buyer) | `0x5db1f72867cfd77db1f2d27c5d19370538985ee29a748567d9647236879bddab` |
| buy_credits(4, 4) 0.4 GEN (buyer) | `0xd86ced5cb1efd3db574ad6b3c2da05e9ec7a3a5beeb27c0833bee8b37e9fd354` |
| reserve_calls(1, 1 commitment) (buyer, paywall) | `0xaed4f873ada8a479e5363d70b4b7ecbd9dadd77206cdd0254184159aee8fc551` |
| reserve_calls(4, 3 commitments) (buyer) | `0x43ef2ae8b4294efca5f2d9154f4f60384aba24d1d81b86cd454836516e634636` |

| # | Check | Result | Tx |
|---|---|---|---|
| 1 | Escrow: seller withdraws inside the dispute window | refused; 1.3 GEN stays held | `0xa64fa0d4c793be4adda20ede56cc8d97f7ebedb22b74ccdbce626e7e102a6705` (FINISHED_WITH_ERROR) |
| 2 | Reservation deducts calls on-chain | listing #2: 3 credits → 1 left, 2 open tickets | `0x8ebc29d7092eb064b0186262450c0cb486f40eae4a1f4b4d84cceee2d465552c` |
| 3 | No ticket | 402, no data | — |
| 4 | Buyer's real purchase tx hash + address, no ticket | 402, no data | — |
| 5 | Ticket of another buyer: attacker sends the buyer's ticket id with their own secret | 401, no data, ticket still OPEN | — |
| 6 | Attacker with no credits tries to reserve | refused by the contract | `0xf0a5f818e68e792f675d8e8ce2e36a6b4aef2558f58382cc6718997429ade03a` (FINISHED_WITH_ERROR) |
| 7 | Gateway without a key | 503, no data, ticket still OPEN | — |
| 8 | Ticket request (metered) | 200 only after `consume_ticket` FINALIZED | `0xb678672adc7bc5aa2c240b7031dbb57806f2b19690fdce67f1ea11636307662f` |
| 9 | Replay: same ticket and secret again | 401, no data | — |
| 10 | Replay on-chain: `consume_ticket` sent directly for the consumed ticket | refused by the contract | `0x27a71bb7f378cba1d6eb05d39a505b085e9fb9c272a82b3a0e0dfa46bb7fa82c` (FINISHED_WITH_ERROR) |
| 11 | Concurrent: 3 simultaneous requests on ONE ticket | exactly one 200, two 401; unreserved credit untouched | `0xa739c783133718fe40a96945f1eef40c49760a37458bdf01f350c0536037052c` |
| 12 | Paywall-once: free ticket on listing #1 | 200; access stays unlimited | `0xc993b5e133af3d6c221aac8a8eeda3bb6024df6045ec0d61ae8780b8dbe8b1c3` |
| 13 | Bad listing #4: one of 3 reserved calls consumed | 200 | `0x6bcdd48456a55a728fdb17d7bd0be38c1de9fcb1ca3e3923c63a7862e0019e10` |
| 14 | `verify_delivery(4)` | MISMATCH, confidence 96 | `0x53014da65cab23524ffff6028f5e34e8f02d91f5463198c14085685c7ecdb296` |
| 15 | Escrow: bad listing's seller withdraws before the refund | refused; 0.4 GEN frozen by the verdict | `0x1bd92889cf3dd742838df6d0d486ad9bce80b1095355aae99aaec094873266d2` (FINISHED_WITH_ERROR) |
| 16 | Partial refund: 4 credits bought, 1 consumed | buyer refunded 0.3 GEN; seller keeps 0.1 GEN; 2 open tickets voided | `0x28c7031fb3fadcb8355b1bcac789e50999a6570fa4cdee42631a5c6cd3d94ca8` |
| 17 | Ticket voided by the refund | 402, no data | — |
| 18 | Second refund request | refused by the contract | `0xbc52da5c5e2a76147ad47becd8e875d707d039e3b5b84fb02dcf0f7bdce57ef2` (FINISHED_WITH_ERROR) |
| 19 | Bad listing's seller withdraws the one delivered call | 0.1 GEN paid out, nothing left | `0xba8f0567c4fab40d7fa416bbf53163afd153158a6f78e99a557959dd0a98f13b` |
| 20 | Escrow: MATCH verdict on listing #1 (confidence 92) releases that purchase early | seller withdraws exactly 1 GEN; listing #2's 0.3 GEN stays held | verify `0xda872557a73d9c25d14ec00f2a236a01f6b13ee0bb3f4b6e0e50bd9b6626f407`, withdraw `0x5ca47dc76709010c08cd44dc1edf6d2d8856ba3345fd2c39d13b90acde3e7183` |

### Known limits

- **Not verified in a real browser:** the buttons of the Pages demo and of
  the gateway page (`frontend/`) were not clicked in a browser for this
  milestone, and `npm run test:browser` was not re-run. The Pages live
  read was not observed in a browser either.
- **Window-elapsed release is not shown live.** The window is 24 hours;
  release after it passes is covered by the contract tests only. Early
  release on `MATCH` and freezing on `MISMATCH` are shown live.
- **The registered gateway is a discarded throwaway.** The live check
  registered a throwaway account as gateway. The owner must call
  `set_gateway` again before running a gateway against this contract.
- **`UNREACHABLE` was not produced live** (the bad listing returned
  MISMATCH); it is covered by the contract tests.
- A buyer who loses a ticket secret can call `release_ticket` to get the
  call back. The gateway fetches the seller's URL before consuming, so a
  failed fetch costs no call; but the fetch and the consumption are two
  steps, so a gateway crash between them is possible in either direction.
- The ticket secret travels to the gateway in a request header: use HTTPS
  in front of a real gateway. A secret is single-use.
- The gateway only fetches public `http(s)` URLs, but DNS-rebinding
  protection is not implemented.
- A seller can change nothing about a listing after creation; there is no
  delisting.
- studionet is a test network; GEN here has no value.

## Architecture

```
buyer ──buy_access / buy_credits──▶ contract (payment held in escrow)
buyer ──reserve_calls(sha256(secret))──▶ contract (calls deducted, ticket OPEN)
buyer ──GET /data/:id  X-Ticket, X-Ticket-Secret──▶ gateway
gateway ──get_ticket (finalized state)──▶ contract
gateway ──consume_ticket(ticket, secret)──▶ contract (checks secret, marks CONSUMED)
gateway ◀── FINALIZED ── then fetches data_url and answers 200
anyone ──verify_delivery──▶ contract fetches data_url, validators judge, verdict stored
seller ──withdraw──▶ only released purchases (window passed or MATCH; frozen on MISMATCH/UNREACHABLE)
buyer ──request_refund──▶ unused portion back after MISMATCH/UNREACHABLE
```

## Contract API (`contracts/marketplace.py`, 737 lines)

| Method | Kind | Purpose |
|---|---|---|
| `create_listing(title, description, data_url, model, price_wei)` | write | list a data product |
| `buy_access(listing_id)` | write, payable | paywall / subscription purchase, held in escrow |
| `buy_credits(listing_id, credits)` | write, payable | metered purchase, held in escrow |
| `reserve_calls(listing_id, commitments)` | write | reserve up to 20 calls; returns ticket ids |
| `consume_ticket(ticket_id, secret)` | write, gateway only | consume one ticket; checks `sha256(secret)` |
| `release_ticket(ticket_id)` | write, buyer only | give an open ticket's call back |
| `verify_delivery(listing_id)` | write, non-deterministic | fetch source, LLM verdict, consensus |
| `request_refund(listing_id)` | write | unused portion back after MISMATCH / UNREACHABLE |
| `withdraw()` | write | pay out released purchases to the seller |
| `set_gateway(address)` | write, owner only | register the gateway account |
| `get_listing`, `list_listings`, `listing_count` | view | catalogue |
| `get_access`, `has_access`, `get_purchase`, `refundable` | view | buyer state |
| `get_ticket`, `find_ticket` | view | ticket state (`usable` flag) |
| `get_verdict` | view | latest verdict of a listing |
| `seller_escrow`, `seller_balance`, `contract_balance`, `get_config` | view | escrow breakdown and settings |

## Run it

No install step is documented here on purpose: review `package.json`
first. Dependencies are `genlayer-js` 2.2.0 and `viem`; the Python tools
are `genvm-lint` and `gltest`.

### 1. Tests + lint

```bash
npm run lint
npm run test:contract
npm test
```

### 2. Gateway

```bash
# demo mode (no contract): 402 answers only, never releases data
node gateway/server.js

# against the contract; the key must belong to the account registered with set_gateway
CONTRACT_ADDRESS=0x08D144F944fB505830BB68eE408d168e92579A3F GATEWAY_PRIVATE_KEY=0x… node gateway/server.js
```

Buyer side, from a terminal:

```bash
node gateway/client.mjs new-secret          # prints a secret and its commitment
CONTRACT=0x08D144F944fB505830BB68eE408d168e92579A3F PRIVATE_KEY=0x… node deploy/interact.mjs buy 2 3        # 3 credits on listing #2
CONTRACT=0x08D144F944fB505830BB68eE408d168e92579A3F PRIVATE_KEY=0x… node deploy/interact.mjs reserve 2 <commitment>
TICKET_SECRET=0x… node gateway/client.mjs http://localhost:8787 2 <ticket id>
```

Routes: `/` page, `/listings`, `/ticket/:ticketId`, `/data/:id`,
`POST /verify/:id`, `/health`.

### 3. Deploy

```bash
PRIVATE_KEY=0x… node deploy/deploy.mjs      # DISPUTE_WINDOW_SECONDS defaults to 86400
```

Deploys, reads the contract address from the deploy transaction's
`to_address`, seeds the 3 listings from `data/listings.json` and writes
`deployment.json`. Keys are read from the environment only and are never
written to disk.

### 4. Live check

```bash
CONTRACT=0x… OWNER_PRIVATE_KEY=0x… node deploy/live-check.mjs
```

## x402 note

Standard x402 (Coinbase spec) pays USDC via EIP-3009 through a
facilitator, and the payment payload is itself a signed authorization.
Gen402 adapts it to GenLayer: the asset is GEN on `eip155:61999`, the
payee is the marketplace contract itself, and payment happens as an
ordinary contract call. Because that call is public, the proof presented
to the gateway is not the transaction hash but a ticket the buyer reserved
on-chain plus the secret behind its commitment, which the contract checks.
There is no facilitator and no API key. The 402 body keeps the standard
shape (`x402Version`, `accepts[]` with `scheme: "exact"`) so x402 clients
can parse it.

## Repo layout

```
contracts/marketplace.py   Gen402Marketplace: escrow, tickets, verdicts, refunds
gateway/core.js            the access decision: ticket, secret, consumption, queue
gateway/chain.js           studionet adapter (genlayer-js 2.x, fee-aware writes)
gateway/server.js          HTTP server (plain Node http)
gateway/client.mjs         make a secret; ticket request from a terminal
frontend/index.html        gateway page; frontend/app.js its script
docs/index.html            static Pages demo (live read, recorded fallback)
docs/render.js             the only code that renders untrusted text
docs/app.js                page logic: live read from the contract, recorded fallback
docs/live.js               the live read: one call at a time, retries, all-or-nothing per section
docs/recorded.json         timeline, checks and the recorded state snapshot shown when the live read fails
tools/build-recorded.mjs   regenerates docs/recorded.json from deployment.json and live-check-results.json
tools/snapshot.mjs         read-only: stores the contract's public state in docs/recorded.json as the fallback snapshot
tests/test_marketplace.py  21 direct-mode contract tests (gltest)
tests/gateway.test.mjs     ticket ownership, replay, failed + concurrent consumption
tests/server.test.mjs      HTTP-level checks against the real server
tests/render.test.mjs      injected markup (strict fake DOM + source scan)
tests/browser/             real-browser injected-markup check (not re-run for this milestone)
deploy/lib.mjs             shared fee-aware helpers
deploy/deploy.mjs          deploy + seed
deploy/interact.mjs        state / buy / reserve / ticket / release / verify / refund / withdraw / set-gateway
deploy/buy_credits.mjs     buy metered credits
deploy/live-check.mjs      the live run above
deployment.json            Milestone 1 deployment record
live-check-results.json    Milestone 1 live run, 20 of 20 (public data only)
live-check-*.json          records of the superseded contract's runs (2026-11-27/28)
data/listings.json         the 3 seeded listings (demo-mode catalogue)
data/sample-report.json    human-readable sample of the listing-#3 payload shape
```
