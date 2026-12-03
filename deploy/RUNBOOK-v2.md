# Milestone 2 deploy runbook (studionet)

Exact order for the scheduled deploy run. One command at a time, each waited
to its end before the next. Nothing here contains a secret.

## Stop conditions (stop and report, do not work around)

- Any command exits **3** (the RPC answered with a rate limit). Nothing is
  retried. Later, run the *same* command again: it resumes.
- Exit **4** (a transaction is still pending): run the same command again later.
- Exit **5** (a send with an unknown outcome): read the message; do not re-send.
- Exit **2** (configuration), e.g. the key does not belong to `EXPECTED_DEPLOYER`.
- A failing test, lint error, or any security notice.
- Never run `npm install` / `pip install` here; `node_modules` and `.venv` are already in place.

## Environment

| Variable | Used by | Value |
|---|---|---|
| `PRIVATE_KEY` | `deploy/deploy.mjs` only | the deployer's studionet test key. Set it in the process environment for the two deploy commands only; never write it to a file, a log or a commit. |
| `EXPECTED_DEPLOYER` | deploy, live check | `0xfD7d408f5Cc0A4d507bDc41c48B4A00A8C9Fc399` (the deploy refuses any other key before sending) |
| `INSTANCE` | deploy | unset = production; `test` = the second, labelled test instance |
| `GATEWAY_ADDRESS` | deploy (production) | `seller` = the seller account serves its own listings (no extra key exists; it can be changed later with `set_listing_gateway`, which restarts the hold clock of payments in escrow). Or the `0x` address of a dedicated gateway account. **Decide before the run.** |
| `GATEWAY_URL` | deploy (production) | empty until a public gateway is live |
| `DISPUTE_WINDOW_SECONDS` | deploy (production) | default `86400` |
| `CONTRACT` | live check, snapshot | production address, from `deployment.json` |
| `TEST_CONTRACT` | live check | test instance address, from `deployment.test.json` |
| `CORE_ON` | live check | `test` (default) or `prod`, see step 4 |

The live check, the snapshot and the page tools need **no key**: the live
check creates throwaway accounts and funds them with the Studio faucet.

## 0. Before anything is sent

```bash
cd ~/workspace/genlayer-x402-marketplace
git status --short            # must be clean
git checkout v2
npm run lint                  # genvm-lint: pass
.venv/bin/python -m pytest tests/ -q
npm test
for f in deploy/*.mjs tools/*.mjs; do node --check "$f"; done
ls *.state.local.json 2>/dev/null   # expect nothing; a leftover file means an earlier run is open: resume it, do not start over
```

If anything fails, stop: nothing is deployed.

## 1. Deploy the production instance and seed the 3 listings

```bash
EXPECTED_DEPLOYER=0xfD7d408f5Cc0A4d507bDc41c48B4A00A8C9Fc399 GATEWAY_ADDRESS=seller node deploy/deploy.mjs
```

(`PRIVATE_KEY` comes from the environment of the run.) 4 transactions: the
deploy and 3 `create_listing`. Writes `deployment.json` (the Milestone 1
record is already archived as `previous/deployment-milestone1.json`).
Interrupted? Run the same command again: it confirms what was sent and
continues; it never deploys twice.

## 2. Deploy the test instance

```bash
EXPECTED_DEPLOYER=0xfD7d408f5Cc0A4d507bDc41c48B4A00A8C9Fc399 INSTANCE=test node deploy/deploy.mjs
```

1 transaction, no listings. Writes `deployment.test.json`. After this step
the key is not needed again: remove it from the environment.

## 3. Read the two addresses

```bash
export CONTRACT=$(node -p "require('./deployment.json').contractAddress")
export TEST_CONTRACT=$(node -p "require('./deployment.test.json').contractAddress")
echo "$CONTRACT $TEST_CONTRACT"
```

## 4. Live check (no key)

```bash
EXPECTED_DEPLOYER=0xfD7d408f5Cc0A4d507bDc41c48B4A00A8C9Fc399 node deploy/live-check-v2.mjs
```

Default `CORE_ON=test` — 26 transactions, 21 checks:

- production: a new buyer buys 2 credits on the seeded metered listing,
  reserves a call, a wrong gateway is refused, `verify_delivery` → MATCH (4 tx);
- test instance: the core suite with its own throwaway seller (buy access, buy
  credits, reserve, wrong gateway refused, gateway consumes,
  `set_listing_window`, `set_listing_gateway`, withdraw refused, verify,
  withdraw after MATCH with balance proof; 14 tx) and the deliberately wrong
  listing (MISMATCH → 0.3 GEN refund and 0.1 GEN seller payout, both with
  balance proof; 8 tx).

`CORE_ON=prod` instead runs the 14-transaction core suite on the production
instance (22 transactions, 17 checks). It leaves two scripted listings on the
marketplace for good — the contract has no delisting — so it is not the default.

Expect roughly 40–70 minutes (validators plus request pacing; an estimate,
not measured). Writes `live-check-results.json`; exit 0 only if every check
passes. Interrupted or exit 3/4: run the same command again. The state file
`live-check-v2.state.local.json` (git-ignored, mode 600) holds the throwaway
accounts' keys until every check has passed; do not commit or print it.

If a check fails: stop, keep the files, report which check and its recorded
details. Do not edit the script to make it pass.

## 5. Record for the page (no key)

```bash
node tools/snapshot.mjs          # 2 reads -> docs/recorded.json (snapshot)
node tools/build-recorded.mjs    # timeline + checks + snapshot -> docs/recorded.json
node tools/set-contract.mjs      # docs/index.html -> the new production address
npm test
```

## 6. By hand, then commit

- `README.md`: the contract table, the "live contract" note near the top, the
  example commands and the "Limits" list still describe Milestone 1 — replace
  with the new address, the results in `live-check-results.json`
  (counts as recorded, including any failure) and what was **not** proven
  (below). Deployer by address only; no personal name, no submission notes.
- Commit on `v2`: `deployment.json`, `deployment.test.json`,
  `live-check-results.json`, `docs/recorded.json`, `docs/index.html`,
  `README.md`. Check `git status` shows no `*.local.json` and no log file.
- Merging `v2` into `main` and pushing publishes the page: do that only as
  the approved last step of the run, after everything above is green.

## What this run does not prove

- The HTTP gateway (`gateway/server.js`: 402 / 200 / 421) is not exercised
  against the Milestone 2 contract; tickets are consumed by direct calls.
- With `GATEWAY_ADDRESS=seller` nobody consumes a ticket on the production
  listings during the run (that would need the seller's key).
- Wallet writes from the page in a real browser.
- A release by the dispute window simply elapsing (the shortest window is 1 h);
  releases are shown through a MATCH verdict.
