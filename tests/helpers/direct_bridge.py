"""JSON-lines bridge: runs the real contract in gltest direct mode so that
deploy/live-check-v2.mjs can be dry-run offline (tests/live-check-v2.test.mjs).

No network, no key. One process = one contract instance. The bridge keeps a
small balance ledger (payable values in, EthSend payouts out, a flat fee per
write) so the script's eth_getBalance proofs are exercised too.

stdin:  one JSON object per line, {"op": ...}
stdout: one JSON object per line, {"ok": true, "result": ...} or {"ok": false, "error": "..."}
"""
import json
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

from gltest.direct import VMContext, deploy_contract

CONTRACT = Path(__file__).resolve().parent.parent.parent / "contracts" / "marketplace.py"
STEP_SECONDS = 20


def main():
    # Own copies of stdin / stdout: the direct-mode VM swaps the process ones.
    inp = os.fdopen(os.dup(0), "r", encoding="utf-8")
    out = os.fdopen(os.dup(1), "w", encoding="utf-8")

    def say(obj):
        out.write(json.dumps(obj) + "\n")
        out.flush()

    vm = VMContext()
    sends = []

    def hook(_vm, request):
        if "PostMessage" in request:
            raise AssertionError("an account cannot receive an internal message")
        if "EthSend" in request:
            sends.append((bytes(request["EthSend"]["address"].as_bytes).hex(), int(request["EthSend"]["value"])))
        return None

    vm._gl_call_hook = hook
    ledger = {}
    clock = [datetime(2026, 12, 8, 1, 0, 0, tzinfo=timezone.utc)]

    def set_clock():
        stamp = clock[0].strftime("%Y-%m-%dT%H:%M:%SZ")
        vm.warp(stamp)
        gl_mod = sys.modules.get("genlayer.gl")
        if gl_mod is not None and getattr(gl_mod, "message_raw", None) is not None:
            gl_mod.message_raw["datetime"] = stamp

    def arg(value):
        if isinstance(value, dict) and "$address" in value:
            return bytes.fromhex(value["$address"][2:])
        if isinstance(value, dict) and "$int" in value:
            return int(value["$int"])
        return value

    def plain(value):
        if isinstance(value, (str, bool)) or value is None:
            return value
        if isinstance(value, int):
            return str(value) if abs(value) > 2 ** 53 else value
        return str(value)

    def bal(address):
        return ledger.get(address.lower().replace("0x", ""), 0)

    def add(address, amount):
        key = address.lower().replace("0x", "")
        ledger[key] = ledger.get(key, 0) + amount

    with vm.activate():
        contract = None
        for line in iter(inp.readline, ""):
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
                op = msg["op"]
                result = None
                if op == "deploy":
                    vm.sender = bytes.fromhex(msg["sender"][2:])
                    set_clock()
                    contract = deploy_contract(CONTRACT, vm)
                    set_clock()
                elif op == "mock":
                    vm.mock_web(r".*", {"status": 200, "body": msg.get("body", '{"current":{"temperature_2m":29.4}}')})
                    for pattern, verdict in msg["verdicts"]:
                        vm.mock_llm(pattern, json.dumps({"verdict": verdict, "confidence": 91, "reason": "dry-run verdict " + verdict}))
                elif op == "fund":
                    add(msg["address"], int(msg["wei"]))
                elif op == "balance":
                    result = str(bal("contract" if msg["address"] == "contract" else msg["address"]))
                elif op == "warp":
                    clock[0] += timedelta(seconds=int(msg["seconds"]))
                    set_clock()
                elif op == "read":
                    vm.sender = bytes(20)
                    vm.value = 0
                    result = plain(getattr(contract, msg["fn"])(*[arg(a) for a in msg.get("args", [])]))
                elif op == "write":
                    clock[0] += timedelta(seconds=STEP_SECONDS)
                    value = int(msg.get("value", "0"))
                    fee = int(msg.get("fee", "0"))
                    add(msg["sender"], -fee)
                    if bal(msg["sender"]) < value:
                        raise RuntimeError("sender cannot pay the value")
                    snap = vm.snapshot()
                    set_clock()
                    vm.sender = bytes.fromhex(msg["sender"][2:])
                    vm.value = value
                    del sends[:]
                    try:
                        returned = getattr(contract, msg["fn"])(*[arg(a) for a in msg.get("args", [])])
                    except Exception as exc:  # the call is refused: nothing changes
                        vm.revert(snap)
                        set_clock()
                        vm.value = 0
                        say({"ok": True, "result": {"executed": False, "error": str(exc)[:300]}})
                        continue
                    vm.value = 0
                    add(msg["sender"], -value)
                    add("contract", value)
                    for payee, amount in sends:
                        add("contract", -amount)
                        add(payee, amount)
                    result = {"executed": True, "returned": plain(returned)}
                else:
                    raise ValueError("unknown op " + str(op))
                say({"ok": True, "result": result})
            except Exception as exc:
                say({"ok": False, "error": type(exc).__name__ + ": " + str(exc)[:300]})


if __name__ == "__main__":
    main()
