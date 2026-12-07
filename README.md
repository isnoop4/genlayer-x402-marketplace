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

## Milestone 2 (deployed 2026-12-07)

> The live contract `0xCb2c6d86B5726f40a00147F483fE7d20f51F6850` runs
> the Milestone 2 rules below. It was deployed and live-checked on
> studionet on 2026-12-07: 21 of 21 checks pass, 26 transactions
> (full record: [`live-check-results.json`](live-check-results.json)).

### What changed

1. **Every listing has its own gateway.** `create_listing` takes the
   account that serves the listing (and, optionally, the public URL where
   it answers). `consume_ticket` succeeds only for the gateway of the
   ticket's own listing. The marketplace-wide gateway and the owner-only
   `set_gateway` are gone, so any seller can list data and serve it from
   their own gateway. Passing the zero address means "the seller account
   serves it".
2. **Every listing has its own dispute window**, 1 hour to 30 days
   (0 selects 24 hours). Each purchase stores the window it was bought
   under.
3. **Seller updates cannot escape a buyer's window.**
   - `set_listing_window` applies to purchases made after it. Payments
     already in escrow keep the window they were bought under, whether the
     seller shortens or lengthens it.
   - `set_listing_gateway` takes effect at once for tickets: the old
     gateway can no longer consume, the new one can, and open tickets stay
     valid. Because buyers paid while another gateway was serving, the
     dispute clock of every payment of that listing still in escrow
     restarts: it is released only by a `MATCH` verdict recorded after the
     change, or one full window after the change. Changing the gateway can
     therefore only lengthen a buyer's protection. Changing only the URL
     restarts nothing. A buyer can always take a reserved call back with
     `release_ticket`, and refunds work as before.
4. **No admin.** The deployer is recorded for reference and has no special
   method.
5. **Batch views** `market_snapshot()`, `recent_activity(limit)` and
   `account_overview(account)` answer a page in one read each (studionet
   allows about 30 requests a minute). Wei amounts in these views are
   decimal strings.
6. **Gateway.** A gateway process serves only the listings that name its
   own account. For any other listing it answers `421` and names the
   listing's gateway, before it reads a ticket or uses a secret. The 402
   body carries the listing's gateway account, URL and dispute window.
   `/listings` marks each listing `served_here`.
7. **The Pages page is now an app** (`docs/`), mobile first. Without a
   wallet it is read-only. With an injected wallet (`window.ethereum`) it
   can buy access or calls, reserve call tickets (the secret is made in the
   browser and only its sha256 goes on-chain), release a ticket, ask for
   verification, request a refund, create a listing with its gateway and
   window, change a listing's gateway or window, and withdraw. Every write
   is simulated and fee-estimated first, then shown as preparing, confirm
   in wallet, pending, and finalized or failed with a plain message. The
   page reads either contract generation; on the Milestone 1 contract the
   listing-management forms are switched off and say why.

### Tests for this branch

| Suite | Command | Result |
|---|---|---|
| Contract lint | `npm run lint` | pass, 28 methods (17 view, 11 write) |
| Contract (gltest direct mode) | `npm run test:contract` | 30 passed |
| Gateway, server, rendering, app chain layer | `npm test` | 110 passed, 0 failed |

Focused additions: a wrong gateway is rejected (the seller, the deployer
and the gateway of another listing included); two listings of one seller
release on their own windows; shortening a window does not release an
existing payment sooner; a gateway change voids an earlier `MATCH` for
release and restarts the clock; only the seller can change a listing; the
gateway process refuses a listing that names another gateway without
reading the ticket.

### What is still demo or unverified

- **The HTTP gateway was not exercised against the Milestone 2
  contract.** The live check consumed tickets by direct calls; the
  gateway's 402 / 200 / 421 answers against this contract are covered
  by the gateway tests only.
- **No ticket was consumed on the production listings.** The seeded
  listings name the seller account as their gateway
  (`GATEWAY_ADDRESS=seller`) and no live gateway ran, so the
  production buy → reserve → `MATCH` path used a direct `verify_delivery`,
  not a gateway consumption.
- **Real wallet writes are untested.** The page's flows were exercised in
  headless Chromium (390 px and 1280 px) against an in-page stand-in for
  the chain and the wallet, because that browser has no network access.
  The stand-in checks the page's own logic (states, amounts in wei,
  arguments, disabled states), not GenLayer. Loading `genlayer-js` 2.2.0
  from esm.sh in a real browser, a real wallet's network switch, and a
  real finalized write from the page have not been observed.
- **No public gateway is running.** A listing's gateway URL is whatever its
  seller publishes; until one is live, a buyer can pay and reserve but
  cannot fetch data from the page.
- **A release by the dispute window simply elapsing was not shown live.**
  The shortest window is 1 hour; releases are shown through `MATCH`
  verdicts, and window-elapsed release is covered by the contract tests
  only.
- **The contract cannot see a silent gateway.** The verdict judges the
  listing's public source, not whether its gateway answers. A buyer keeps
  the reserved call (`release_ticket`), but there is no on-chain proof of
  silence and no refund for it.
- **A seller's gateway account is trusted by that seller only.** It can
  consume that listing's open tickets, nothing else. It cannot move money.
- **Ticket secrets live in the browser's storage.** Clearing site data
  loses them; the calls can then be released, not used.
- The live check ran on the test instance as well as production
  (`deploy/live-check-v2.mjs`, `CORE_ON=test`): the core suite and the
  deliberately wrong listing ran on the test instance, so no scripted
  listings were left on the production marketplace. `deploy/live-check.mjs`
  targets the Milestone 1 contract and refuses to run against Milestone 2.
  The recorded checks further down are from the Milestone 1 deployment.
- There is still no delisting, and the batch views return the newest 60
  listings only.

The sections below describe the deployed Milestone 2 contract. The
Milestone 1 live run is kept as history further down.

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
| Contract (Milestone 2) | [`0xCb2c6d86B5726f40a00147F483fE7d20f51F6850`](https://explorer-studio.genlayer.com/address/0xCb2c6d86B5726f40a00147F483fE7d20f51F6850) |
| Test instance (Milestone 2) | [`0x48728fce9F1850FDdF377aE2344c8320CD6Cd045`](https://explorer-studio.genlayer.com/address/0x48728fce9F1850FDdF377aE2344c8320CD6Cd045) — labelled test instance, target of the scripted live check, not the marketplace |
| Deployer / seller of listings 1–3 | `0xfD7d408f5Cc0A4d507bDc41c48B4A00A8C9Fc399` |
| Deploy tx | `0x8da21cf6c8b11a034d89ce88887e9006529508916b1cd32f888c94b43aea6e13` — FINALIZED / MAJORITY_AGREE |
| Dispute window | 86400 s (24 h) on each seeded listing; per listing, 1 h to 30 days |
| Gateway of the seeded listings | the seller account (`GATEWAY_ADDRESS=seller`); no gateway URL, no live gateway |
| `create_listing` #1 | `0xfa15f0eba42c02053a113f1a896ec72a7a4d4460440a8e5598021bccb4bda0e8` — FINALIZED |
| `create_listing` #2 | `0x5c502a039940dda2fc8a71e46c83844a88f112f5856edbfc82904038216cae20` — FINALIZED |
| `create_listing` #3 | `0xddf837cb19ff7d676818f6a7257d91bd666d98dba83a69b526a8eb64dac8ed3b` — FINALIZED |
| Deployed | 2026-12-07 |

Full record: [`deployment.json`](deployment.json); test instance:
[`deployment.test.json`](deployment.test.json).

**Superseded:** the Milestone 1 contract
`0x12FEc02F3720EeFCE12430b329a27572dbDebd96` (deployed 2026-11-30, 20 of
20 live checks) still exists on studionet and still runs the Milestone 1
rules, but it is no longer the live marketplace. Its records are kept in
`previous/` and in the historical sections below.

**Superseded (payouts never arrived):** the earlier Milestone 1 contract
`0x08D144F944fB505830BB68eE408d168e92579A3F` paid buyers and sellers with
`gl.get_contract_at(addr).emit_transfer(...)`, an internal contract-to-contract
message that an ordinary account cannot receive. Its transactions finalized and
its books recorded a 0.3 GEN refund and seller withdrawals of 0.1 GEN and 1 GEN,
but the GEN never left: that contract still holds 1.7 GEN, everything ever paid
into it. This was found by reading balances. The contract above pays through an
external message (`@gl.evm.contract_interface`), the contract tests fail on any
internal payout message, and the live check now reads the payee's and the
contract's balance around every payout. The old records are kept in
`previous/`.

**Superseded:** the first contract `0x3B0850628992B0F322D1Af7196a9337AdF7655B4` (gateway v2, instant seller
withdraw, gateway-side proof and replay state) is older still.
It is left untouched on studionet; its live-run records
are kept in `live-check-partial.json`, `live-check-2026-11-28.json` and
`live-check-2026-11-28-complete.json`.

## The listings

| # | Title | Model | Price | Source (public, re-fetchable by validators) |
|---|-------|-------|-------|----------------------------------------------|
| 1 | BTC Price Snapshot | 0 paywall | 1 GEN once, permanent | CoinGecko simple price API |
| 2 | Jakarta Weather Now | 1 metered | 0.1 GEN per credit | Open-Meteo forecast API |
| 3 | Top Crypto Market Brief | 2 subscription | 2 GEN per 30-call bundle | CoinGecko markets API (BTC+ETH) |

Prices are `u256` wei (1 GEN = 10¹⁸ wei). Listings 1–3 use public APIs
with no API key, so any validator can re-fetch them. The deliberately
wrong listing that proved the MISMATCH → freeze → partial-refund path
now lives on the test instance, not on the production marketplace: the
live check sold it there, verified a MISMATCH, refunded 0.3 GEN to the
buyer and paid the seller 0.1 GEN for the one consumed call, all proven
by balance.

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

## Tests (Milestone 2, as deployed)

| Suite | Command | Result |
|---|---|---|
| Contract lint | `npm run lint` | pass, 28 methods (17 view, 11 write) |
| Contract (gltest direct mode) | `npm run test:contract` | 30 passed |
| Gateway, server, rendering, app chain layer | `npm test` | 110 passed, 0 failed |

Focused additions over Milestone 1: per-listing gateway and window in
the state shape and in the 402 body; one `account_overview` read per
account; a wrong gateway is rejected (the seller, the deployer and the
gateway of another listing included); two listings of one seller release
on their own windows; shortening a window does not release an existing
payment sooner; a gateway change voids an earlier `MATCH` for release
and restarts the clock; only the seller can change a listing; the
gateway process refuses a listing that names another gateway without
reading the ticket.

### Live run on studionet (2026-12-07): 21 of 21 checks pass

`deploy/live-check-v2.mjs` ran once against the contract above with
throwaway accounts (seller `0x4a27d1c4Ab93cebc5B7b082faB6aFF7d6a581a85`,
bad seller `0x39d29A04892Da5095DcA0F08097E1b3c2E6c6c04`, gateway
`0x58332E7f347EFFf29307BbBe59275EC0213aC932`, gateway2
`0x37EF64AEa1585f257Cd01b0644a8846709Bfa9cf`, buyer
`0x177124a11dE8f87C9De18701f85118Df0A9cB215`), 26 transactions, all
FINALIZED / MAJORITY_AGREE unless a refusal was expected. 4 checks ran on
production, 17 on the test instance. Full record:
[`live-check-results.json`](live-check-results.json) (public data only).

**Payouts checked by balance.** A payout passes only if the contract fell by
exactly the amount and the payee rose by it, less the fee of the transaction
the payee sent itself (each payee here sends its own refund or withdrawal):

| Payout | Amount | Payee | Payee before → after (GEN) | Contract before → after (GEN) |
|---|---|---|---|---|
| Seller withdraw after MATCH (test instance) | 0.5 GEN | `0x4a27d1c4Ab93cebc5B7b082faB6aFF7d6a581a85` | 2.999607 → 3.499481 | 1.5 → 1.0 |
| Partial refund to the buyer (test instance) | 0.3 GEN | `0x177124a11dE8f87C9De18701f85118Df0A9cB215` | 9.899133 → 10.199006 | 1.4 → 1.1 |
| Withdraw by the wrong listing's seller (test instance) | 0.1 GEN | `0x39d29A04892Da5095DcA0F08097E1b3c2E6c6c04` | 2.999843 → 3.099716 | 1.1 → 1.0 |

| # | Check | Expected | Result |
|---|---|---|---|
| 1 | production: the production instance is the milestone-2 contract with its seeded listings | version milestone-2, the expected deployer, at least one metered listing | pass |
| 2 | production: a new buyer buys 2 credits on listing #2 and reserves a call | the payment enters escrow; 1 OPEN ticket, 1 call left | pass |
| 3 | production: an account that is not the gateway of listing #2 cannot consume its ticket | refused on-chain; the ticket stays OPEN | pass |
| 4 | production: verify_delivery on listing #2 | validators agree MATCH | pass (MATCH, confidence 96) |
| 5 | test: a seller lists two data sources, each with its own gateway account and a 1 h dispute window | two listings, own gateways, 1 h windows | pass |
| 6 | test: buy access to the paywall listing | payment held in escrow | pass |
| 7 | test: buy 4 credits on the metered listing | 4 credits, payment held | pass |
| 8 | test: reserve 3 call tickets | 3 OPEN tickets | pass |
| 9 | test: an account that is not the listing's gateway cannot consume a ticket | refused on-chain | pass |
| 10 | test: the listing's gateway consumes the ticket | ticket CONSUMED | pass |
| 11 | test: set_listing_window changes only new purchases | old purchases keep their window | pass |
| 12 | test: set_listing_gateway restarts the hold clock of payments still in escrow | held payments released only by a later MATCH or a full window | pass |
| 13 | test: a ticket reserved before the change is served by the new gateway | new gateway consumes, old one cannot | pass |
| 14 | test: the seller cannot withdraw while payments are held and there is no verdict | refused; nothing withdrawable | pass |
| 15 | test: verify_delivery on the metered listing | validators agree MATCH | pass |
| 16 | test: seller withdraw after MATCH | 0.5 GEN arrives in the seller's account; the paywall payment stays held | pass |
| 17 | test: a deliberately wrong listing is sold and partly used | 4 credits bought, 1 call consumed | pass |
| 18 | test: verify_delivery on the wrong listing | validators agree MISMATCH | pass |
| 19 | test: the seller of the wrong listing cannot withdraw | refused; payment frozen by the verdict | pass |
| 20 | test: partial refund: 4 credits bought, 1 consumed | 0.3 GEN refunded to the buyer; open tickets voided | pass |
| 21 | test: the seller keeps only the consumed call | 0.1 GEN arrives in the seller's account; nothing left in escrow | pass |

### Known limits

- **Not verified in a real browser:** the buttons of the Pages app were
  not clicked in a real browser for this milestone, and a real wallet
  write from the page has not been observed.
- **Window-elapsed release is not shown live.** The window is 24 hours;
  release after it passes is covered by the contract tests only. Early
  release on `MATCH` and freezing on `MISMATCH` are shown live.
- **The HTTP gateway was not exercised against the Milestone 2 contract.**
  Tickets were consumed by direct calls during the live check.
- **No ticket was consumed on production.** The seeded listings name the
  seller as gateway and no live gateway ran.
- **`UNREACHABLE` was not produced live** (the wrong listing returned
  MISMATCH); it is covered by the contract tests.
- A buyer who loses a ticket secret can call `release_ticket` to get the
  call back. The gateway fetches the seller's URL before consuming, so a
  failed fetch costs no call; but the fetch and the consumption are two
  steps, so a gateway crash between them is possible in either direction.
- The ticket secret travels to the gateway in a request header: use HTTPS
  in front of a real gateway. A secret is single-use.
- The gateway only fetches public `http(s)` URLs, but DNS-rebinding
  protection is not implemented.
- A seller can change a listing's gateway or window after creation, but
  cannot change its title, description, source or price; there is no
  delisting.
- studionet is a test network; GEN here has no value.

### Live run on studionet (2026-11-30, Milestone 1 — historical): 20 of 20 checks pass

`deploy/live-check.mjs` ran once against the Milestone 1 contract
`0x12FEc02F3720EeFCE12430b329a27572dbDebd96` with a real
gateway process and four throwaway accounts (gateway `0x88321aDB863Bd4A07a39E04305bb9FFb00e3c3ac`,
buyer `0xB67794f9CB939B09E897B5dddf4Ea9481c7E55Ab`, attacker `0xE24182D2b4Fe87F2FCf5f39eCf69a083F2afCcaB`,
second seller `0xd441D9A40741594c643fc0Ec34a4924093E480af`). Every transaction below is FINALIZED /
MAJORITY_AGREE. The Milestone 1 record is kept in `previous/`.

**Payouts checked by balance.** A payout passes only if the contract fell by
exactly the amount and the payee rose by it, less the fee of the transaction
the payee sent itself (each payee here sends its own refund or withdrawal):

| Payout | Amount | Payee | Payee before → after (GEN) | Contract before → after (GEN) | Tx |
|---|---|---|---|---|---|
| Partial refund to the buyer | 0.3 GEN | `0xB67794f9CB939B09E897B5dddf4Ea9481c7E55Ab` | 8.299449 → 8.599323 | 1.7 → 1.4 | `0x6a18a3f96259ee1506a4ed3fb83da166cb8bfeb69ba367ec7b60f94d5b8851e6` |
| Withdraw by the bad listing's seller | 0.1 GEN | `0xd441D9A40741594c643fc0Ec34a4924093E480af` | 9.999843 → 10.099716 | 1.4 → 1.3 | `0x2da74f1103f3da27df6121e1991fa4e59f860a75b7c6d2dbb3c0a585aa8695ef` |
| Withdraw by the owner/seller after MATCH | 1 GEN | `0xfD7d408f5Cc0A4d507bDc41c48B4A00A8C9Fc399` | 1754.730554 → 1755.730427 | 1.3 → 0.3 | `0xe7ded94e1ecee874c7e50957e9f07b3e0b4c82657be30d1fa47af1745d1589a1` |

Setup transactions:

| Step | Tx |
|---|---|
| set_gateway (owner) | `0x02bf6bc4dece678834313a297d6b0902bb254137b81b8879b0e7fe3638f6f3a5` |
| create_listing #4 (second seller, wrong source on purpose) | `0xa3540a4804f85c7defff7b4a6cf63bf32f89bf9e2227648a9c2ac0f56df35949` |
| buy_access(1) 1 GEN (buyer) | `0xc0c5f58a48422620d417a7a638c350dcf64ef432b7abea9021c3136b92b24d52` |
| buy_credits(2, 3) 0.3 GEN (buyer) | `0x55738dc2377f260fee16ae55bfe9524d39df60368fc7a9f5ad71f672b0f3db11` |
| buy_credits(4, 4) 0.4 GEN (buyer) | `0xf1cd8a77da898ebb5dfa622a0b24ddb53f4de479e0a6f30d6e5ffaa92a75a8b8` |
| reserve_calls(2, 2 commitments) (buyer) | `0x75589f8f359de48be97abf1f07aefa2b77d58c21d15b19680a10dcebbb58afd0` |
| reserve_calls(1, 1 commitment) (buyer, paywall) | `0xe7ba98633c79ce8b8052e6806a0b523f69578522bcaa9ae5eca71971857435b9` |
| reserve_calls(4, 3 commitments) (buyer) | `0x15106fcc61e492d8929f2ec41fc93011b797e7b69ea156cb3b52f8944207d2cc` |

| # | Check | Expected | Result | Tx |
|---|---|---|---|---|
| 1 | escrow: seller withdraw inside the dispute window | refused; 1.3 GEN stays held, nothing withdrawable | pass | `0x946752a1d155bcb20e5001faea0b1f12ccc33f4c8acb650f6f8c0e51bcbfaa1d` (FINISHED_WITH_ERROR) |
| 2 | tickets: reservation deducted the calls on-chain | listing #2: 3 credits -> 1 left, 2 open tickets | pass | — |
| 3 | no ticket | 402 with the x402 price, no data | pass (HTTP 402) | — |
| 4 | first flow: the buyer's real purchase tx hash + address, no ticket | 402, no data | pass (HTTP 402) | — |
| 5 | ticket of another buyer: attacker presents the buyer's (public) ticket id with their own secret | 401, no data, ticket still OPEN | pass (HTTP 401) | — |
| 6 | ticket of another buyer: attacker with no credits tries to reserve a ticket | refused by the contract | pass | `0x4f4c1396a80d9b544c9080350fe6bc25c4977254e9a0ceca3ad204438ba60344` (FINISHED_WITH_ERROR) |
| 7 | gateway without a key | 503, no data, ticket still OPEN | pass (HTTP 503) | — |
| 8 | ticket request #1 (metered) | 200 with data only after consume_ticket is FINALIZED; ticket CONSUMED | pass (HTTP 200) | `0xe4c572d8efe5c5dab6efd9a3bbca943e8f52e38bbcc95bcdd02bbc30e93b7bb3` |
| 9 | replay: the same ticket and secret again | 401, no data | pass (HTTP 401) | — |
| 10 | replay on-chain: consume_ticket for the consumed ticket sent directly by the gateway account | refused by the contract | pass | `0x2ec6f470ff7333afc4fa8b8154d1bb742f0b0c37e49d423fd8b0e406a854b7c8` (FINISHED_WITH_ERROR) |
| 11 | concurrent: 3 simultaneous requests with ONE reserved ticket | exactly one served; 1 unreserved credit untouched | pass | `0x60ee72939ad3eaab6c99fe0b677639b832c92528771cd5676135302936588499` |
| 12 | paywall-once: free ticket on listing #1 | 200 with data after a FINALIZED consumption; access still unlimited | pass (HTTP 200) | `0xa8da86eedf03a23b1a844011774b1bd548b4819a6ff636052e59250b93aa0005` |
| 13 | bad listing #4: one of the 3 reserved calls is consumed | 200 (the gateway serves what the seller's URL returns) | pass (HTTP 200) | `0x20af6b96b2af1ddc3b9cc104f337905a59240f9dbbd83790ad6468dda236d8ee` |
| 14 | verify_delivery(4) | validators agree on MISMATCH or UNREACHABLE | pass (MISMATCH, confidence 99) | — |
| 15 | escrow: the seller of the bad listing tries to withdraw before the buyer asks for a refund | refused; 0.4 GEN frozen by the verdict | pass | `0x2e20698fdcaf3426cc9d06c92c6469df5fccab6b423945e31307974e4c32f6c8` (FINISHED_WITH_ERROR) |
| 16 | partial refund: 4 credits bought, 1 consumed -> refund of the 3 unused (2 open tickets + 1 credit) | refund 0.3 GEN; seller keeps 0.1 GEN; open tickets voided | pass | `0x6a18a3f96259ee1506a4ed3fb83da166cb8bfeb69ba367ec7b60f94d5b8851e6` |
| 17 | a ticket voided by the refund | 402, no data | pass (HTTP 402) | — |
| 18 | second refund request | refused by the contract (nothing left to refund) | pass | `0xead7f892b7700615c10cb6a0e49dc8af8ef228eac87de227c0645e2415590dd0` (FINISHED_WITH_ERROR) |
| 19 | the bad listing's seller withdraws the price of the one delivered call | 0.1 GEN paid out, nothing left | pass | `0x2da74f1103f3da27df6121e1991fa4e59f860a75b7c6d2dbb3c0a585aa8695ef` |
| 20 | escrow: MATCH verdict on listing #1 releases that purchase before the window ends | seller withdraws exactly 1 GEN; listing #2's 0.3 GEN stays held | pass (MATCH, confidence 95) | `0xe7ded94e1ecee874c7e50957e9f07b3e0b4c82657be30d1fa47af1745d1589a1` |

Verdict transactions: `verify_delivery(4)` `0xa9763ecb07ef7d7b943a0e9055d394db89389a4221294b0f7394728449952270`, `verify_delivery(1)` `0x4e610e10fb3e99bf93ad24c75e1440377c35a3e0aa0a5842c60f4a7d9d624536`.

### Known limits of the Milestone 1 run

- **Not verified in a real browser:** the buttons of the Pages demo and of
  the gateway page (`frontend/`) were not clicked in a browser for this
  milestone, and `npm run test:browser` was not re-run. The Pages live
  read was not observed in a browser either.
- **Window-elapsed release is not shown live.** The window is 24 hours;
  release after it passes is covered by the contract tests only. Early
  release on `MATCH` and freezing on `MISMATCH` are shown live.
- **The registered gateway was a discarded throwaway.** The live check
  registered a throwaway account as gateway. The owner had to call
  `set_gateway` again before running a gateway against that contract.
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
- A seller could change nothing about a listing after creation on the
  Milestone 1 contract; there was no delisting.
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

## Contract API (`contracts/marketplace.py`, 1,027 lines, Milestone 2)

| Method | Kind | Purpose |
|---|---|---|
| `create_listing(title, description, data_url, model, price_wei, gateway, gateway_url, dispute_window_seconds)` | write | list a data product with its own gateway and dispute window |
| `set_listing_gateway(listing_id, gateway, gateway_url)` | write, seller only | new gateway account and / or URL; a new account restarts the dispute clock of held payments |
| `set_listing_window(listing_id, dispute_window_seconds)` | write, seller only | new window for future purchases only |
| `buy_access(listing_id)` | write, payable | paywall / subscription purchase, held in escrow |
| `buy_credits(listing_id, credits)` | write, payable | metered purchase, held in escrow |
| `reserve_calls(listing_id, commitments)` | write | reserve up to 20 calls; returns ticket ids |
| `consume_ticket(ticket_id, secret)` | write, the listing's gateway only | consume one ticket; checks `sha256(secret)` |
| `release_ticket(ticket_id)` | write, buyer only | give an open ticket's call back |
| `verify_delivery(listing_id)` | write, non-deterministic | fetch source, LLM verdict, consensus |
| `request_refund(listing_id)` | write | unused portion back after MISMATCH / UNREACHABLE |
| `withdraw()` | write | pay out released purchases to the seller |
| `get_listing`, `list_listings`, `listing_count` | view | catalogue |
| `get_access`, `has_access`, `get_purchase`, `refundable` | view | buyer state |
| `get_ticket`, `find_ticket` | view | ticket state (`usable` flag) |
| `get_verdict` | view | latest verdict of a listing |
| `seller_escrow`, `seller_balance`, `contract_balance`, `get_config` | view | escrow breakdown and settings |
| `market_snapshot`, `recent_activity`, `account_overview` | view | one-read page data (wei as strings) |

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

# against the contract; the key must belong to the account a listing names as its gateway
# (Milestone 2: per listing; on the deployed contract the seeded listings name the seller)
CONTRACT_ADDRESS=0xCb2c6d86B5726f40a00147F483fE7d20f51F6850 GATEWAY_PRIVATE_KEY=0x… node gateway/server.js
```

Buyer side, from a terminal:

```bash
node gateway/client.mjs new-secret          # prints a secret and its commitment
CONTRACT=0xCb2c6d86B5726f40a00147F483fE7d20f51F6850 PRIVATE_KEY=0x… node deploy/interact.mjs buy 2 3        # 3 credits on listing #2
CONTRACT=0xCb2c6d86B5726f40a00147F483fE7d20f51F6850 PRIVATE_KEY=0x… node deploy/interact.mjs reserve 2 <commitment>
TICKET_SECRET=0x… node gateway/client.mjs http://localhost:8787 2 <ticket id>
```

Routes: `/` page, `/listings`, `/ticket/:ticketId`, `/data/:id`,
`POST /verify/:id`, `/health`.

### 3. Deploy

```bash
PRIVATE_KEY=0x… EXPECTED_DEPLOYER=0x… GATEWAY_ADDRESS=seller node deploy/deploy.mjs   # or GATEWAY_ADDRESS=0x<gateway account>
PRIVATE_KEY=0x… EXPECTED_DEPLOYER=0x… INSTANCE=test node deploy/deploy.mjs           # second, labelled test instance
```

The deploy refuses to send anything unless the key belongs to
`EXPECTED_DEPLOYER`. Full order and environment: [`deploy/RUNBOOK-v2.md`](deploy/RUNBOOK-v2.md).

Deploys, reads the contract address from the deploy transaction's
`to_address`, seeds the 3 listings from `data/listings.json` and writes
`deployment.json`. Keys are read from the environment only and are never
written to disk.

### 4. Live check

```bash
CONTRACT=0x… TEST_CONTRACT=0x… node deploy/live-check-v2.mjs    # Milestone 2: no key, throwaway accounts, resumable
CONTRACT=0x… OWNER_PRIVATE_KEY=0x… node deploy/live-check.mjs  # Milestone 1 (historical)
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
docs/index.html            the Pages app (read-only without a wallet, recorded fallback)
docs/render.js             shared rendering of untrusted text (textContent only)
docs/app.js                page logic: tabs, wallet, forms, transaction states
docs/chain.js              contract reads for both generations, fee-aware writes, wallet connection
docs/live.js               the live read: one call at a time, retries, all-or-nothing per section
docs/recorded.json         timeline, checks and the recorded state snapshot shown when the live read fails
tools/build-recorded.mjs   regenerates docs/recorded.json from deployment.json, live-check-results.json and the snapshot
tools/snapshot.mjs         read-only, 2 batch reads: stores the contract's public state in docs/recorded.json as the fallback snapshot
tests/test_marketplace.py  30 direct-mode contract tests (gltest)
tests/chain.test.mjs       the app's chain layer: parsing, state shape, write states, wallet connection
tests/gateway.test.mjs     ticket ownership, replay, failed + concurrent consumption
tests/server.test.mjs      HTTP-level checks against the real server
tests/render.test.mjs      injected markup (strict fake DOM + source scan)
tests/browser/             real-browser injected-markup check (not re-run for this milestone)
deploy/lib.mjs             shared fee-aware helpers (interact / Milestone 1 scripts)
deploy/v2-helpers.mjs      pure helpers: request pacing + rate-limit stop, send-once journal, payout proofs, recorded.json builders
deploy/studio-chain.mjs    studionet adapter (genlayer-js, fee-aware) behind those helpers
deploy/deploy.mjs          deploy + seed; checks EXPECTED_DEPLOYER first; INSTANCE=test for the test instance; resumable
deploy/live-check-v2.mjs   Milestone 2 live check (ran 2026-12-07: 21 of 21, 26 tx)
deploy/RUNBOOK-v2.md       command order and environment for the Milestone 2 deploy
tools/set-contract.mjs     points docs/index.html at deployment.json's contract
tests/v2-helpers.test.mjs  the helpers above, deploy settings and resume logic
tests/studio-chain.test.mjs  adapter against a local stand-in server: rate-limit hard stop
tests/live-check-v2.test.mjs dry run of the live check against the contract in direct mode (tests/helpers/)
deploy/interact.mjs        state / buy / reserve / ticket / release / verify / refund / withdraw / set-gateway / set-window
deploy/buy_credits.mjs     buy metered credits
deploy/live-check.mjs      the Milestone 1 live run above (does not run against Milestone 2)
deployment.json            Milestone 2 deployment record (production + test instance in deployment.test.json)
live-check-results.json    Milestone 2 live run, 21 of 21 (public data only)
live-check-*.json          records of the superseded contract's runs (2026-11-27/28)
data/listings.json         the 3 seeded listings (demo-mode catalogue)
data/sample-report.json    human-readable sample of the listing-#3 payload shape
```
