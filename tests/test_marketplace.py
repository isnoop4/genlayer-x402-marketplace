"""Direct-mode tests for Gen402 Milestone 2 (no server, no network).

Run:  .venv/bin/python -m pytest tests/test_marketplace.py -v
Web + LLM calls are mocked by gltest's VMContext.

IMPORTANT gltest quirk: VMContext.activate() evicts every module loaded
from the GenVM SDK cache when the block exits, so the contract must be
deployed AND exercised inside ONE `with vm.activate():` block per test.
"""
import hashlib
import json
import sys
from pathlib import Path

import pytest
from gltest.direct import VMContext, deploy_contract, create_test_addresses

CONTRACT = Path(__file__).resolve().parent.parent / "contracts" / "marketplace.py"
BTC_URL = "https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd"
ONE_GEN = 10 ** 18
WINDOW = 86400
T0 = "2026-12-01T00:00:00Z"
T_INSIDE = "2026-12-01T23:59:00Z"       # 1 minute before the window ends
T_AFTER = "2026-12-02T00:00:01Z"        # 1 second after the window ends


def warp(vm, timestamp):
    """Move the transaction clock. vm.warp() patches datetime.now() but does
    not refresh the SDK's cached gl.message_raw["datetime"], which is the
    field the contract reads, so update both."""
    vm.warp(timestamp)
    gl_mod = sys.modules.get("genlayer.gl")
    if gl_mod is not None and getattr(gl_mod, "message_raw", None) is not None:
        gl_mod.message_raw["datetime"] = timestamp


def secret(n):
    return bytes([n]) * 32


def commit(n):
    return hashlib.sha256(secret(n)).hexdigest()


def sec_hex(n):
    return "0x" + secret(n).hex()


def hex_of(addr):
    return (addr.as_bytes if hasattr(addr, "as_bytes") else bytes(addr)).hex()


@pytest.fixture()
def env():
    vm = VMContext()
    # Buyers and sellers are accounts: every payout must be an external
    # message (EthSend), never an internal one (PostMessage), which an
    # account cannot receive.
    vm.external_sends = []

    def _hook(_vm, request):
        assert "PostMessage" not in request, "an account cannot receive an internal message"
        if "EthSend" in request:
            vm.external_sends.append(int(request["EthSend"]["value"]))
        return None

    vm._gl_call_hook = _hook
    seller, buyer, other, gateway = create_test_addresses(4)
    return vm, seller, buyer, other, gateway


ZERO = bytes(20)
GATEWAY_URL = "https://gateway.example.org"


def _deploy(vm, seller, gateway=None, window=WINDOW):
    """Deploy; listings created through _create() use this gateway and window."""
    vm.sender = seller
    contract = deploy_contract(CONTRACT, vm)
    warp(vm, T0)
    vm.listing_gateway = gateway
    vm.listing_window = window
    return contract


def _create(contract, sender, vm, model=0, price=ONE_GEN, url=BTC_URL, gateway=None, window=None):
    vm.sender = sender
    if gateway is None:
        gateway = vm.listing_gateway if vm.listing_gateway is not None else ZERO
    return contract.create_listing(
        "BTC Price Snapshot",
        "Live Bitcoin price in USD from the CoinGecko public API.",
        url, model, price, gateway, GATEWAY_URL,
        vm.listing_window if window is None else window,
    )


def _buy_credits(contract, vm, buyer, listing_id, credits, price):
    vm.sender = buyer
    vm.value = credits * price
    contract.buy_credits(listing_id, credits)
    vm.value = 0


def _buy_access(contract, vm, buyer, listing_id, price):
    vm.sender = buyer
    vm.value = price
    contract.buy_access(listing_id)
    vm.value = 0


def _reserve(contract, vm, buyer, listing_id, numbers):
    vm.sender = buyer
    out = json.loads(contract.reserve_calls(listing_id, ",".join(commit(n) for n in numbers)))
    return out["tickets"]


def _consume(contract, vm, gateway, ticket_id, n):
    vm.sender = gateway
    return contract.consume_ticket(ticket_id, sec_hex(n))


def _verify(contract, vm, sender, listing_id, word):
    vm.mock_web(r".*coingecko.*", {"status": 200, "body": '{"bitcoin":{"usd":97432}}'})
    vm.mock_llm(r".*", json.dumps({"verdict": word, "confidence": 92, "reason": "test verdict " + word}))
    vm.sender = sender
    return contract.verify_delivery(listing_id)


# ------------------------------------------------------------------ listings
def test_create_and_list(env):
    vm, seller, *_ = env
    with vm.activate():
        contract = _deploy(vm, seller)
        assert _create(contract, seller, vm) == 1
        assert contract.listing_count() == 1
        listings = json.loads(contract.list_listings())
        assert listings[0]["title"] == "BTC Price Snapshot"
        assert listings[0]["dispute_window"] == WINDOW
        assert listings[0]["gateway"] == hex_of(seller), "zero address means the seller serves the listing"
        assert listings[0]["gateway_url"] == GATEWAY_URL
        cfg = json.loads(contract.get_config())
        assert cfg["version"] == "milestone-2"
        assert cfg["admin"] == "none" and cfg["deployer"] == hex_of(seller)


def test_create_listing_validation_and_window_bounds(env):
    vm, seller, *_ = env
    with vm.activate():
        contract = _deploy(vm, seller)
        good = ("Valid Title", "Valid description here.", BTC_URL, 0, ONE_GEN, ZERO, "", WINDOW)
        def bad(index, value):
            args = list(good)
            args[index] = value
            with pytest.raises(Exception):
                contract.create_listing(*args)
        bad(0, "x")
        bad(2, "ftp://bad")
        bad(3, 9)
        bad(4, 0)
        bad(6, "javascript:alert(1)")
        bad(6, "https://gate way.example")
        bad(6, "https://x.example/" + "a" * 200)
        bad(7, 3599)                                  # below 1 hour
        bad(7, 30 * 86400 + 1)                        # above 30 days
        assert contract.create_listing(*good) == 1
        # 0 means the default window of 24 hours; the bounds themselves are accepted.
        assert contract.create_listing(*good[:7], 0) == 2
        assert contract.create_listing(*good[:7], 3600) == 3
        assert contract.create_listing(*good[:7], 30 * 86400) == 4
        windows = [l["dispute_window"] for l in json.loads(contract.list_listings())]
        assert windows == [WINDOW, 86400, 3600, 30 * 86400]


def test_payment_must_be_exact(env):
    vm, seller, buyer, *_ = env
    with vm.activate():
        contract = _deploy(vm, seller)
        _create(contract, seller, vm, model=0)
        _create(contract, seller, vm, model=1, price=ONE_GEN // 10)
        vm.sender = buyer
        vm.value = ONE_GEN // 2
        with pytest.raises(Exception):
            contract.buy_access(1)
        vm.value = ONE_GEN
        with pytest.raises(Exception):
            contract.buy_credits(1, 1)            # paywall listing
        vm.value = ONE_GEN // 10
        with pytest.raises(Exception):
            contract.buy_access(2)                # metered listing
        with pytest.raises(Exception):
            contract.buy_credits(2, 2)            # underpaid


# -------------------------------------------------------------------- escrow
def test_withdraw_blocked_inside_the_dispute_window(env):
    """FOCUSED: seller cannot withdraw a fresh payment."""
    vm, seller, buyer, *_ = env
    with vm.activate():
        contract = _deploy(vm, seller)
        _create(contract, seller, vm, model=0)
        _buy_access(contract, vm, buyer, 1, ONE_GEN)
        assert contract.seller_balance(seller) == ONE_GEN
        escrow = json.loads(contract.seller_escrow(seller))
        assert escrow["withdrawable_now"] == 0 and escrow["inside_window"] == ONE_GEN
        vm.sender = seller
        with pytest.raises(Exception, match="held in escrow"):
            contract.withdraw()
        warp(vm, T_INSIDE)
        with pytest.raises(Exception, match="held in escrow"):
            contract.withdraw()
        assert contract.seller_balance(seller) == ONE_GEN
        assert json.loads(contract.get_purchase(1))["state"] == "HELD"


def test_withdraw_after_the_window(env):
    vm, seller, buyer, *_ = env
    with vm.activate():
        contract = _deploy(vm, seller)
        _create(contract, seller, vm, model=0)
        _buy_access(contract, vm, buyer, 1, ONE_GEN)
        warp(vm, T_AFTER)
        assert json.loads(contract.seller_escrow(seller))["withdrawable_now"] == ONE_GEN
        vm.sender = seller
        assert contract.withdraw() == ONE_GEN
        assert vm.external_sends[-1] == ONE_GEN, "the withdrawal left as an external message"
        assert contract.seller_balance(seller) == 0
        assert json.loads(contract.get_purchase(1))["state"] == "RELEASED"
        with pytest.raises(Exception, match="Nothing to withdraw"):
            contract.withdraw()


def test_match_verdict_releases_escrow_early(env):
    vm, seller, buyer, other, _ = env
    with vm.activate():
        contract = _deploy(vm, seller)
        _create(contract, seller, vm, model=0)
        _buy_access(contract, vm, buyer, 1, ONE_GEN)
        warp(vm, "2026-12-01T01:00:00Z")
        assert _verify(contract, vm, other, 1, "MATCH") == "MATCH"
        vm.sender = seller
        assert contract.withdraw() == ONE_GEN
        assert vm.external_sends[-1] == ONE_GEN, "the withdrawal left as an external message"
        # A purchase made AFTER that verdict is not covered by it.
        warp(vm, "2026-12-01T02:00:00Z")
        _buy_access(contract, vm, other, 1, ONE_GEN)
        vm.sender = seller
        with pytest.raises(Exception, match="held in escrow"):
            contract.withdraw()


def test_refund_succeeds_after_seller_tries_to_withdraw(env):
    """FOCUSED: the early withdraw no longer defeats the refund."""
    vm, seller, buyer, other, _ = env
    with vm.activate():
        contract = _deploy(vm, seller)
        _create(contract, seller, vm, model=0)
        _buy_access(contract, vm, buyer, 1, ONE_GEN)
        vm.sender = seller
        with pytest.raises(Exception):
            contract.withdraw()                    # attempt 1: inside the window
        assert _verify(contract, vm, other, 1, "MISMATCH") == "MISMATCH"
        warp(vm, "2026-12-05T00:00:00Z")           # long after the window
        vm.sender = seller
        with pytest.raises(Exception, match="held in escrow"):
            contract.withdraw()                    # attempt 2: frozen by the verdict
        assert json.loads(contract.seller_escrow(seller))["frozen_by_verdict"] == ONE_GEN
        assert contract.refundable(buyer, 1) == ONE_GEN
        vm.sender = buyer
        assert contract.request_refund(1) == ONE_GEN
        assert contract.has_access(buyer, 1) is False
        assert contract.seller_balance(seller) == 0
        assert json.loads(contract.get_purchase(1))["state"] == "REFUNDED"
        with pytest.raises(Exception):
            contract.request_refund(1)             # no double refund


def test_refund_requires_bad_verdict(env):
    vm, seller, buyer, other, _ = env
    with vm.activate():
        contract = _deploy(vm, seller)
        _create(contract, seller, vm, model=0)
        _buy_access(contract, vm, buyer, 1, ONE_GEN)
        vm.sender = buyer
        with pytest.raises(Exception, match="No delivery verdict"):
            contract.request_refund(1)
        _verify(contract, vm, other, 1, "MATCH")
        vm.sender = buyer
        with pytest.raises(Exception, match="MISMATCH or UNREACHABLE"):
            contract.request_refund(1)


def test_refund_refused_for_someone_who_never_bought(env):
    vm, seller, buyer, other, _ = env
    with vm.activate():
        contract = _deploy(vm, seller)
        _create(contract, seller, vm, model=0)
        _buy_access(contract, vm, buyer, 1, ONE_GEN)
        _verify(contract, vm, other, 1, "UNREACHABLE")
        vm.sender = other
        with pytest.raises(Exception, match="Nothing to refund"):
            contract.request_refund(1)
        assert contract.seller_balance(seller) == ONE_GEN


def test_released_purchase_is_not_refundable(env):
    vm, seller, buyer, other, _ = env
    with vm.activate():
        contract = _deploy(vm, seller)
        _create(contract, seller, vm, model=0)
        _buy_access(contract, vm, buyer, 1, ONE_GEN)
        warp(vm, T_AFTER)
        vm.sender = seller
        contract.withdraw()
        _verify(contract, vm, other, 1, "MISMATCH")
        vm.sender = buyer
        with pytest.raises(Exception, match="Nothing to refund"):
            contract.request_refund(1)
        assert contract.has_access(buyer, 1) is True


# ------------------------------------------------------------------- tickets
def test_reserve_deducts_credits_and_consume_burns_ticket(env):
    vm, seller, buyer, other, gateway = env
    price = ONE_GEN // 10
    with vm.activate():
        contract = _deploy(vm, seller, gateway)
        _create(contract, seller, vm, model=1, price=price)
        _buy_credits(contract, vm, buyer, 1, 5, price)
        tickets = _reserve(contract, vm, buyer, 1, [1, 2, 3])
        assert tickets == [1, 2, 3]
        rec = json.loads(contract.get_access(buyer, 1))
        assert rec["calls_left"] == 2 and rec["open_tickets"] == 3
        t = json.loads(contract.get_ticket(1))
        assert t["state"] == "OPEN" and t["usable"] is True and t["commit"] == commit(1)
        assert t["buyer"] == hex_of(buyer)
        assert contract.find_ticket(buyer, commit(2)) == 2
        assert _consume(contract, vm, gateway, 1, 1) == 2
        t = json.loads(contract.get_ticket(1))
        assert t["state"] == "CONSUMED" and t["usable"] is False
        assert json.loads(contract.get_purchase(1))["used"] == 1
        vm.sender = buyer
        with pytest.raises(Exception, match="Not enough calls left"):
            contract.reserve_calls(1, ",".join(commit(n) for n in (10, 11, 12)))
        with pytest.raises(Exception):
            contract.reserve_calls(1, "abc")
        with pytest.raises(Exception, match="already used"):
            contract.reserve_calls(1, commit(1))
        with pytest.raises(Exception):
            contract.reserve_calls(1, "")


def test_ticket_replay_rejected(env):
    """FOCUSED: one ticket = one call, enforced by the contract."""
    vm, seller, buyer, other, gateway = env
    price = ONE_GEN // 10
    with vm.activate():
        contract = _deploy(vm, seller, gateway)
        _create(contract, seller, vm, model=1, price=price)
        _buy_credits(contract, vm, buyer, 1, 2, price)
        (ticket,) = _reserve(contract, vm, buyer, 1, [7])
        _consume(contract, vm, gateway, ticket, 7)
        with pytest.raises(Exception, match="already consumed"):
            _consume(contract, vm, gateway, ticket, 7)
        rec = json.loads(contract.get_access(buyer, 1))
        assert rec["calls_left"] == 1 and rec["consumed"] == 1 and rec["open_tickets"] == 0


def test_ticket_of_another_buyer_rejected(env):
    """FOCUSED: a ticket id is public and unlocks nothing; a buyer without
    credits cannot reserve; only the gateway consumes; only the buyer releases."""
    vm, seller, buyer, other, gateway = env
    price = ONE_GEN // 10
    with vm.activate():
        contract = _deploy(vm, seller, gateway)
        _create(contract, seller, vm, model=1, price=price)
        _buy_credits(contract, vm, buyer, 1, 2, price)
        (ticket,) = _reserve(contract, vm, buyer, 1, [7])
        vm.sender = other
        with pytest.raises(Exception, match="Not enough calls left"):
            contract.reserve_calls(1, commit(8))
        with pytest.raises(Exception, match="Wrong ticket secret"):
            _consume(contract, vm, gateway, ticket, 8)
        for sender in (other, buyer, seller):
            vm.sender = sender
            with pytest.raises(Exception, match="Only the gateway of this listing"):
                contract.consume_ticket(ticket, sec_hex(7))
        vm.sender = other
        with pytest.raises(Exception, match="Only the buyer"):
            contract.release_ticket(ticket)
        assert json.loads(contract.get_ticket(ticket))["state"] == "OPEN"
        _consume(contract, vm, gateway, ticket, 7)


def test_cannot_consume_more_than_reserved(env):
    """FOCUSED (contract side of concurrency): N tickets -> at most N consumptions."""
    vm, seller, buyer, other, gateway = env
    price = ONE_GEN // 10
    with vm.activate():
        contract = _deploy(vm, seller, gateway)
        _create(contract, seller, vm, model=1, price=price)
        _buy_credits(contract, vm, buyer, 1, 2, price)
        tickets = _reserve(contract, vm, buyer, 1, [1, 2])
        served = 0
        for _attempt in range(3):                  # each ticket presented 3 times
            for ticket, n in zip(tickets, (1, 2)):
                try:
                    _consume(contract, vm, gateway, ticket, n)
                    served += 1
                except Exception:
                    pass
        assert served == 2
        rec = json.loads(contract.get_access(buyer, 1))
        assert rec["calls_left"] == 0 and rec["consumed"] == 2
        vm.sender = buyer
        with pytest.raises(Exception, match="Not enough calls left"):
            contract.reserve_calls(1, commit(3))


def test_release_ticket_returns_the_call(env):
    vm, seller, buyer, other, gateway = env
    price = ONE_GEN // 10
    with vm.activate():
        contract = _deploy(vm, seller, gateway)
        _create(contract, seller, vm, model=1, price=price)
        _buy_credits(contract, vm, buyer, 1, 1, price)
        (ticket,) = _reserve(contract, vm, buyer, 1, [1])
        assert contract.has_access(buyer, 1) is False
        vm.sender = buyer
        assert contract.release_ticket(ticket) == 1
        with pytest.raises(Exception, match="not open"):
            _consume(contract, vm, gateway, ticket, 1)
        vm.sender = buyer
        with pytest.raises(Exception, match="not open"):
            contract.release_ticket(ticket)


def test_paywall_tickets_are_free_and_single_use(env):
    vm, seller, buyer, other, gateway = env
    with vm.activate():
        contract = _deploy(vm, seller, gateway)
        _create(contract, seller, vm, model=0)
        vm.sender = buyer
        with pytest.raises(Exception, match="Not enough calls left"):
            contract.reserve_calls(1, commit(1))   # has not paid
        _buy_access(contract, vm, buyer, 1, ONE_GEN)
        vm.sender = buyer
        vm.value = ONE_GEN
        with pytest.raises(Exception, match="already owned"):
            contract.buy_access(1)
        vm.value = 0
        tickets = _reserve(contract, vm, buyer, 1, [1, 2])
        _consume(contract, vm, gateway, tickets[0], 1)
        with pytest.raises(Exception, match="already consumed"):
            _consume(contract, vm, gateway, tickets[0], 1)
        assert contract.has_access(buyer, 1) is True
        _reserve(contract, vm, buyer, 1, [3])


def test_subscription_bundle(env):
    vm, seller, buyer, other, gateway = env
    with vm.activate():
        contract = _deploy(vm, seller, gateway)
        _create(contract, seller, vm, model=2, price=2 * ONE_GEN)
        _buy_access(contract, vm, buyer, 1, 2 * ONE_GEN)
        assert json.loads(contract.get_access(buyer, 1))["calls_left"] == 30
        tickets = _reserve(contract, vm, buyer, 1, list(range(1, 21)))
        assert len(tickets) == 20
        vm.sender = buyer
        with pytest.raises(Exception, match="1-20"):
            contract.reserve_calls(1, ",".join(commit(n) for n in range(30, 51)))


# ------------------------------------------------------------ partial refund
def test_partial_refund_amount_is_correct(env):
    """FOCUSED: 10 credits bought, 3 consumed, 2 reserved-unconsumed, 5 left
    -> refund 7/10 of the payment, the seller keeps 3/10; open tickets die."""
    vm, seller, buyer, other, gateway = env
    price = ONE_GEN // 10
    with vm.activate():
        contract = _deploy(vm, seller, gateway)
        _create(contract, seller, vm, model=1, price=price)
        _buy_credits(contract, vm, buyer, 1, 10, price)
        tickets = _reserve(contract, vm, buyer, 1, [1, 2, 3, 4, 5])
        for ticket, n in zip(tickets[:3], (1, 2, 3)):
            _consume(contract, vm, gateway, ticket, n)
        _verify(contract, vm, other, 1, "UNREACHABLE")
        assert contract.refundable(buyer, 1) == 7 * price
        vm.sender = buyer
        assert contract.request_refund(1) == 7 * price
        rec = json.loads(contract.get_access(buyer, 1))
        assert rec["calls_left"] == 0 and rec["open_tickets"] == 0 and rec["refunded"] == 7 * price
        assert json.loads(contract.get_ticket(tickets[3]))["usable"] is False
        with pytest.raises(Exception, match="voided by a refund"):
            _consume(contract, vm, gateway, tickets[3], 4)
        vm.sender = buyer
        with pytest.raises(Exception, match="voided by a refund"):
            contract.release_ticket(tickets[4])
        escrow = json.loads(contract.seller_escrow(seller))
        assert escrow["available"] == 3 * price and escrow["held"] == 0
        vm.sender = seller
        assert contract.withdraw() == 3 * price
        assert contract.seller_balance(seller) == 0


def test_partial_refund_leaves_a_released_purchase_alone(env):
    vm, seller, buyer, other, gateway = env
    with vm.activate():
        contract = _deploy(vm, seller, gateway)
        _create(contract, seller, vm, model=2, price=3 * ONE_GEN)      # 30 calls for 3 GEN
        _buy_access(contract, vm, buyer, 1, 3 * ONE_GEN)
        warp(vm, T_AFTER)
        tickets = _reserve(contract, vm, buyer, 1, list(range(1, 11)))
        for ticket, n in zip(tickets, range(1, 11)):
            _consume(contract, vm, gateway, ticket, n)                 # 10 of 30 used
        vm.sender = seller
        assert contract.withdraw() == 3 * ONE_GEN                      # first purchase released
        _buy_access(contract, vm, buyer, 1, 3 * ONE_GEN)               # second purchase, held
        _verify(contract, vm, other, 1, "MISMATCH")
        vm.sender = buyer
        assert contract.request_refund(1) == 3 * ONE_GEN               # only the held one
        assert json.loads(contract.get_access(buyer, 1))["calls_left"] == 20


def test_verify_delivery_records_verdict_with_time(env):
    vm, seller, buyer, other, _ = env
    with vm.activate():
        contract = _deploy(vm, seller)
        _create(contract, seller, vm)
        warp(vm, "2026-12-01T03:00:00Z")
        assert _verify(contract, vm, other, 1, "MATCH") == "MATCH"
        stored = json.loads(contract.get_verdict(1))
        assert stored["verdict"] == "MATCH" and stored["confidence"] == 92
        assert stored["at"] == 1796094000
        assert vm.run_validator(leader_result={"verdict": "MATCH", "confidence": 85, "reason": "x"}) is True
        assert vm.run_validator(leader_result={"verdict": "MISMATCH", "confidence": 85, "reason": "x"}) is False


# ------------------------------------------- milestone 2: per-listing gateway
def test_only_the_listings_own_gateway_can_consume(env):
    """FOCUSED: a wrong gateway is rejected — the seller, the deployer and the
    gateway of ANOTHER listing included."""
    vm, seller, buyer, other, gateway = env
    price = ONE_GEN // 10
    with vm.activate():
        contract = _deploy(vm, seller)
        _create(contract, seller, vm, model=1, price=price, gateway=gateway)      # listing 1 -> gateway
        _create(contract, other, vm, model=1, price=price, gateway=other)         # listing 2 -> other
        _buy_credits(contract, vm, buyer, 1, 2, price)
        _buy_credits(contract, vm, buyer, 2, 1, price)
        (t1,) = _reserve(contract, vm, buyer, 1, [1])
        (t2,) = _reserve(contract, vm, buyer, 2, [2])
        for wrong in (seller, other, buyer):
            with pytest.raises(Exception, match="Only the gateway of this listing"):
                _consume(contract, vm, wrong, t1, 1)
        with pytest.raises(Exception, match="Only the gateway of this listing"):
            _consume(contract, vm, gateway, t2, 2)       # right key, wrong listing
        assert json.loads(contract.get_ticket(t1))["state"] == "OPEN"
        _consume(contract, vm, gateway, t1, 1)
        _consume(contract, vm, other, t2, 2)
        assert json.loads(contract.get_ticket(t1))["state"] == "CONSUMED"
        assert json.loads(contract.get_ticket(t2))["state"] == "CONSUMED"


def test_zero_gateway_means_the_seller_serves(env):
    vm, seller, buyer, other, gateway = env
    with vm.activate():
        contract = _deploy(vm, seller)
        _create(contract, seller, vm, model=0, gateway=ZERO)
        _buy_access(contract, vm, buyer, 1, ONE_GEN)
        (t,) = _reserve(contract, vm, buyer, 1, [5])
        with pytest.raises(Exception, match="Only the gateway of this listing"):
            _consume(contract, vm, gateway, t, 5)
        _consume(contract, vm, seller, t, 5)


def test_gateway_update_is_seller_only_and_takes_effect_for_tickets(env):
    """FOCUSED: seller update rules for the gateway."""
    vm, seller, buyer, other, gateway = env
    price = ONE_GEN // 10
    with vm.activate():
        contract = _deploy(vm, seller, gateway)
        _create(contract, seller, vm, model=1, price=price)
        _buy_credits(contract, vm, buyer, 1, 2, price)
        t1, t2 = _reserve(contract, vm, buyer, 1, [1, 2])
        for stranger in (buyer, other, gateway):
            vm.sender = stranger
            with pytest.raises(Exception, match="Only the seller"):
                contract.set_listing_gateway(1, other, GATEWAY_URL)
        vm.sender = seller
        with pytest.raises(Exception, match="Nothing to change"):
            contract.set_listing_gateway(1, gateway, GATEWAY_URL)
        with pytest.raises(Exception):
            contract.set_listing_gateway(1, other, "ftp://nope")
        out = json.loads(contract.set_listing_gateway(1, other, "https://new.example.org"))
        assert out["dispute_clock_restarted"] is True
        listing = json.loads(contract.get_listing(1))
        assert listing["gateway"] == hex_of(other) and listing["gateway_url"] == "https://new.example.org"
        # Open tickets stay valid, but only the new gateway can consume them.
        with pytest.raises(Exception, match="Only the gateway of this listing"):
            _consume(contract, vm, gateway, t1, 1)
        _consume(contract, vm, other, t1, 1)
        # The buyer can always take a reserved call back.
        vm.sender = buyer
        assert contract.release_ticket(t2) == 1


def test_gateway_change_restarts_the_dispute_clock_of_held_payments(env):
    """FOCUSED: a seller cannot escape a buyer's window by changing the gateway;
    the change can only lengthen it."""
    vm, seller, buyer, other, gateway = env
    with vm.activate():
        contract = _deploy(vm, seller, gateway)
        _create(contract, seller, vm, model=0)
        _buy_access(contract, vm, buyer, 1, ONE_GEN)                 # T0
        warp(vm, "2026-12-01T01:00:00Z")
        assert _verify(contract, vm, other, 1, "MATCH") == "MATCH"   # would release early
        warp(vm, "2026-12-01T02:00:00Z")
        vm.sender = seller
        contract.set_listing_gateway(1, other, GATEWAY_URL)          # clock restarts at 02:00
        with pytest.raises(Exception, match="held in escrow"):
            contract.withdraw()                                      # the old MATCH no longer releases
        escrow = json.loads(contract.seller_escrow(seller))
        assert escrow["inside_window"] == ONE_GEN
        assert escrow["next_release_at"] == 1796090400 + WINDOW      # 02:00 + 24 h
        warp(vm, T_AFTER)                                            # past the ORIGINAL window
        vm.sender = seller
        with pytest.raises(Exception, match="held in escrow"):
            contract.withdraw()
        warp(vm, "2026-12-02T02:00:01Z")                             # a full window after the change
        vm.sender = seller
        assert contract.withdraw() == ONE_GEN


def test_match_after_a_gateway_change_releases_and_url_only_change_restarts_nothing(env):
    vm, seller, buyer, other, gateway = env
    with vm.activate():
        contract = _deploy(vm, seller, gateway)
        _create(contract, seller, vm, model=0)
        _buy_access(contract, vm, buyer, 1, ONE_GEN)
        warp(vm, "2026-12-01T01:00:00Z")
        vm.sender = seller
        out = json.loads(contract.set_listing_gateway(1, gateway, "https://moved.example.org"))
        assert out["dispute_clock_restarted"] is False
        assert json.loads(contract.get_listing(1))["gateway_changed_at"] == 0
        contract.set_listing_gateway(1, other, "https://moved.example.org")
        warp(vm, "2026-12-01T03:00:00Z")
        assert _verify(contract, vm, other, 1, "MATCH") == "MATCH"   # recorded after the change
        vm.sender = seller
        assert contract.withdraw() == ONE_GEN


def test_refund_still_works_after_a_gateway_change(env):
    vm, seller, buyer, other, gateway = env
    with vm.activate():
        contract = _deploy(vm, seller, gateway)
        _create(contract, seller, vm, model=0)
        _buy_access(contract, vm, buyer, 1, ONE_GEN)
        vm.sender = seller
        contract.set_listing_gateway(1, other, GATEWAY_URL)
        _verify(contract, vm, other, 1, "MISMATCH")
        vm.sender = buyer
        assert contract.request_refund(1) == ONE_GEN
        assert vm.external_sends[-1] == ONE_GEN


# -------------------------------------------- milestone 2: per-listing window
def test_each_listing_releases_on_its_own_window(env):
    """FOCUSED: two listings of one seller, 1 hour and 7 days."""
    vm, seller, buyer, other, _ = env
    with vm.activate():
        contract = _deploy(vm, seller)
        _create(contract, seller, vm, model=0, window=3600)
        _create(contract, seller, vm, model=0, window=7 * 86400)
        _buy_access(contract, vm, buyer, 1, ONE_GEN)
        _buy_access(contract, vm, buyer, 2, ONE_GEN)
        assert json.loads(contract.get_purchase(1))["window"] == 3600
        assert json.loads(contract.get_purchase(2))["window"] == 7 * 86400
        warp(vm, "2026-12-01T00:59:59Z")
        vm.sender = seller
        with pytest.raises(Exception, match="held in escrow"):
            contract.withdraw()
        warp(vm, "2026-12-01T01:00:00Z")
        vm.sender = seller
        assert contract.withdraw() == ONE_GEN                       # only the 1-hour listing
        escrow = json.loads(contract.seller_escrow(seller))
        assert escrow["inside_window"] == ONE_GEN
        assert escrow["next_release_at"] == 1796083200 + 7 * 86400
        warp(vm, "2026-12-07T23:59:59Z")
        vm.sender = seller
        with pytest.raises(Exception, match="held in escrow"):
            contract.withdraw()
        warp(vm, "2026-12-08T00:00:00Z")
        vm.sender = seller
        assert contract.withdraw() == ONE_GEN


def test_window_update_is_seller_only_and_never_touches_held_payments(env):
    """FOCUSED: seller update rules for the window. Shortening it does not
    release an existing payment sooner; lengthening does not hold it longer."""
    vm, seller, buyer, other, _ = env
    with vm.activate():
        contract = _deploy(vm, seller)
        _create(contract, seller, vm, model=1, price=ONE_GEN, window=86400)
        _buy_credits(contract, vm, buyer, 1, 1, ONE_GEN)             # purchase 1, bought under 24 h
        vm.sender = other
        with pytest.raises(Exception, match="Only the seller"):
            contract.set_listing_window(1, 3600)
        vm.sender = seller
        with pytest.raises(Exception, match="Nothing to change"):
            contract.set_listing_window(1, 86400)
        with pytest.raises(Exception):
            contract.set_listing_window(1, 60)
        assert contract.set_listing_window(1, 3600) == 3600          # shorten
        warp(vm, "2026-12-01T02:00:00Z")                             # past 1 h, inside 24 h
        vm.sender = seller
        with pytest.raises(Exception, match="held in escrow"):
            contract.withdraw()
        _buy_credits(contract, vm, other, 1, 1, ONE_GEN)             # purchase 2, bought under 1 h
        assert json.loads(contract.get_purchase(1))["window"] == 86400
        assert json.loads(contract.get_purchase(2))["window"] == 3600
        vm.sender = seller
        contract.set_listing_window(1, 30 * 86400)                   # lengthen
        warp(vm, "2026-12-01T03:00:01Z")
        vm.sender = seller
        assert contract.withdraw() == ONE_GEN                        # purchase 2 only
        assert json.loads(contract.get_purchase(1))["state"] == "HELD"
        warp(vm, T_AFTER)
        vm.sender = seller
        assert contract.withdraw() == ONE_GEN                        # purchase 1 after its own 24 h


def test_there_is_no_admin_method(env):
    vm, seller, *_ = env
    with vm.activate():
        contract = _deploy(vm, seller)
        for name in ("set_gateway", "set_owner", "transfer_ownership", "pause", "set_dispute_window"):
            assert not hasattr(contract, name), name


# ------------------------------------------------ milestone 2: batch views
def test_batch_views_answer_a_page_in_three_reads(env):
    vm, seller, buyer, other, gateway = env
    price = ONE_GEN // 10
    with vm.activate():
        contract = _deploy(vm, seller, gateway)
        _create(contract, seller, vm, model=1, price=price)
        _create(contract, other, vm, model=0, price=3 * ONE_GEN, gateway=other)
        _buy_credits(contract, vm, buyer, 1, 3, price)
        t1, t2 = _reserve(contract, vm, buyer, 1, [1, 2])
        _consume(contract, vm, gateway, t1, 1)
        _verify(contract, vm, other, 1, "MISMATCH")

        market = json.loads(contract.market_snapshot())
        assert [l["id"] for l in market["listings"]] == [1, 2]
        assert market["listings"][0]["price_wei"] == str(price), "wei amounts are strings"
        assert market["listings"][0]["verdict"]["verdict"] == "MISMATCH"
        assert market["listings"][1]["verdict"] is None
        assert market["contract_balance"] == str(int(contract.contract_balance()))
        assert [s["seller"] for s in market["sellers"]] == [hex_of(seller), hex_of(other)]
        assert market["sellers"][0]["escrow"]["frozen_by_verdict"] == str(3 * price)
        assert market["config"]["purchases"] == 1 and market["config"]["tickets"] == 2

        recent = json.loads(contract.recent_activity(10))
        assert [t["id"] for t in recent["tickets"]] == [2, 1]
        assert recent["tickets"][0]["usable"] is True and recent["tickets"][1]["state"] == "CONSUMED"
        assert recent["purchases"][0]["amount"] == str(3 * price)
        assert recent["purchases"][0]["release_due"] == 1796083200 + WINDOW
        assert len(json.loads(contract.recent_activity(0))["tickets"]) == 1
        assert len(json.loads(contract.recent_activity(999))["tickets"]) == 2

        mine = json.loads(contract.account_overview(buyer))
        assert mine["account"] == hex_of(buyer) and mine["selling"] == [] and mine["serving"] == []
        (acc,) = mine["access"]
        assert acc["listing_id"] == 1 and acc["calls_left"] == 1 and acc["open_tickets"] == 1
        assert acc["consumed"] == 1 and acc["paid"] == str(3 * price)
        assert acc["refundable"] == str(2 * price), "2 of 3 calls unused"
        assert [(t["id"], t["state"]) for t in acc["tickets"]] == [(1, "CONSUMED"), (2, "OPEN")]
        sells = json.loads(contract.account_overview(seller))
        assert sells["selling"] == [1] and sells["serving"] == [] and sells["access"] == []
        assert sells["escrow"]["held"] == str(3 * price)
        assert json.loads(contract.account_overview(gateway))["serving"] == [1]
        both = json.loads(contract.account_overview(other))
        assert both["selling"] == [2] and both["serving"] == [2]
