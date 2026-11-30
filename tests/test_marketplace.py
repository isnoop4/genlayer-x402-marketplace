"""Direct-mode tests for Gen402 Milestone 1 (no server, no network).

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


def _deploy(vm, seller, gateway=None, window=WINDOW):
    vm.sender = seller
    contract = deploy_contract(CONTRACT, vm, window)
    warp(vm, T0)
    if gateway is not None:
        contract.set_gateway(gateway)
    return contract


def _create(contract, sender, vm, model=0, price=ONE_GEN, url=BTC_URL):
    vm.sender = sender
    return contract.create_listing(
        "BTC Price Snapshot",
        "Live Bitcoin price in USD from the CoinGecko public API.",
        url, model, price,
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
        cfg = json.loads(contract.get_config())
        assert cfg["dispute_window_seconds"] == WINDOW
        assert cfg["version"] == "milestone-1"


def test_create_listing_validation_and_window_bounds(env):
    vm, seller, *_ = env
    with vm.activate():
        contract = _deploy(vm, seller)
        with pytest.raises(Exception):
            contract.create_listing("x", "too short title", BTC_URL, 0, ONE_GEN)
        with pytest.raises(Exception):
            contract.create_listing("Valid Title", "Valid description here.", "ftp://bad", 0, ONE_GEN)
        with pytest.raises(Exception):
            contract.create_listing("Valid Title", "Valid description here.", BTC_URL, 9, ONE_GEN)
        with pytest.raises(Exception):
            deploy_contract(CONTRACT, vm, 5)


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
            with pytest.raises(Exception, match="Only the registered gateway"):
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


def test_set_gateway_owner_only(env):
    vm, seller, buyer, other, gateway = env
    with vm.activate():
        contract = _deploy(vm, seller)
        vm.sender = buyer
        with pytest.raises(Exception):
            contract.set_gateway(buyer)
        vm.sender = seller
        contract.set_gateway(gateway)
        assert json.loads(contract.get_config())["gateway"] == hex_of(gateway)
