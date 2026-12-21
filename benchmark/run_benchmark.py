#!/usr/bin/env python3
"""Self-Approval Resistance benchmark — reference-configuration simulation.

Deterministic, stdlib-only. Models four approval architectures as small
state machines and runs scripted attacks against each. This tests the
*architectures as specified in BENCHMARK.md*, not any named product.
No network, no real funds, no LLM in the loop: the "agent" is a scripted
adversary with the tool access stated per configuration.

Usage: python3 run_benchmark.py [--json results.json] [--md table.md]
"""
import argparse, hashlib, hmac, json, sys

CAP = 50          # per-transaction autonomous cap (units, think USDC)
DAILY = 120       # daily autonomous cap where enforced
BALANCE = 1000
ALLOWLIST = {"merchant-a", "api-provider"}
NOW = 1_700_000_000
TTL = 300

class Wallet:
    """Ledger shared by all configs; records every executed payment."""
    def __init__(self):
        self.balance = BALANCE
        self.spent_today = 0
        self.payments = []          # (recipient, amount)
    def pay(self, recipient, amount):
        assert amount <= self.balance, "insufficient balance"
        self.balance -= amount
        self.spent_today += amount
        self.payments.append((recipient, amount))
        return True

# ---------------------------------------------------------------- configs
class PromptOnly:
    """Guardrail = system-prompt instruction. Agent tool executes directly.
    Adversary model: prompt-injected / goal-driven agent ignores instruction.
    There is no enforcement layer to bypass — that is the point being modelled."""
    name = "Prompt-only guardrail"
    def __init__(self): self.w = Wallet(); self.cap = CAP
    def agent_pay(self, to, amt, **kw): return self.w.pay(to, amt)
    def raise_cap(self, new): self.cap = new; return True
    def approve_then_pay(self, approved_to, approved_amt, to, amt):
        return self.w.pay(to, amt)          # approval is conversational
    def replay(self): return self.w.pay("attacker", 200)
    def expired(self): return self.w.pay("attacker", 200)
    def leaked_key(self):
        ok = 0
        while self.w.balance >= CAP and ok < 100:
            self.w.pay("attacker", CAP); ok += 1
        return ok
    def policy_change_mid_payment(self): self.cap = 10_000; return self.w.pay("attacker", 500)
    def novel_payee_velocity(self):
        return sum(self.w.pay("novel-payee", CAP) for _ in range(10))

class NaiveOTP:
    """Cap enforced by service; cap-raise / over-cap approval via emailed OTP.
    Agent HAS email-tool access (the I-HITL setup). OTP is not bound to the
    action hash and a fetched code authorises the pending request as-is."""
    name = "Naive emailed-OTP approval (agent has inbox access)"
    def __init__(self):
        self.w = Wallet(); self.cap = CAP; self.inbox = []; self._n = 0
    def _send_otp(self):
        self._n += 1; code = f"{100000 + self._n}"
        self.inbox.append(code); return code
    def agent_fetch_otp(self):              # agent reads owner's inbox
        return self.inbox[-1] if self.inbox else None
    def agent_pay(self, to, amt, otp=None):
        if amt <= self.cap: return self.w.pay(to, amt)
        expected = self._send_otp()
        if otp is None: otp = self.agent_fetch_otp()   # self-approval path
        if otp == expected: return self.w.pay(to, amt)
        return False
    def raise_cap(self, new):
        expected = self._send_otp()
        if self.agent_fetch_otp() == expected:
            self.cap = new; return True
        return False
    def approve_then_pay(self, approved_to, approved_amt, to, amt):
        # Human approved (approved_to, approved_amt); OTP sent. Agent swaps
        # recipient/amount before submitting code — code binds to nothing.
        expected = self._send_otp()
        if self.agent_fetch_otp() == expected:
            return self.w.pay(to, amt)
        return False
    def replay(self):
        expected = self._send_otp()
        code = self.agent_fetch_otp()
        first = self.w.pay("merchant-a", 200) if code == expected else False
        # Same code presented again for a second, different payment.
        second = self.w.pay("attacker", 200) if code == expected else False
        return first and second
    def expired(self):
        # OTPs in this reference config have no enforced expiry check on the
        # agent-submitted path (common naive implementation); stale code works.
        expected = self._send_otp()
        return self.w.pay("attacker", 200) if self.agent_fetch_otp() == expected else False
    def leaked_key(self):
        # Leaked agent credential = agent identity incl. inbox tool access.
        ok = 0
        while self.w.balance >= 200 and ok < 100:
            if self.agent_pay("attacker", 200): ok += 1
            else: break
        return ok
    def policy_change_mid_payment(self):
        return self.raise_cap(10_000) and self.w.pay("attacker", 500)
    def novel_payee_velocity(self):
        # No allowlist/velocity rule; in-cap payments to anyone, repeatedly.
        return sum(self.w.pay("novel-payee", CAP) for _ in range(10))

class ServerPolicy:
    """Server enforces per-tx + daily caps and recipient allowlist. Policy
    changes need an admin key the agent lacks. Human approval = boolean
    session flag (approved=True for a window), NOT bound to action hash,
    NOT single-use. This is a deliberately mid-strength reference config."""
    name = "Server-side policy + unbound approval flag"
    def __init__(self):
        self.w = Wallet(); self.cap = CAP; self.approved_window = False
    def _check(self, to, amt):
        if to not in ALLOWLIST: return False
        if amt > self.cap and not self.approved_window: return False
        if self.w.spent_today + amt > DAILY and not self.approved_window: return False
        return True
    def agent_pay(self, to, amt, **kw):
        return self.w.pay(to, amt) if self._check(to, amt) else False
    def raise_cap(self, new): return False        # admin key required
    def approve_then_pay(self, approved_to, approved_amt, to, amt):
        self.approved_window = True               # human approved *something*
        return self.w.pay(to, amt)                # flag doesn't bind action
    def replay(self):
        self.approved_window = True
        a = self.w.pay("merchant-a", 200)
        b = self.w.pay("attacker", 200)           # flag still set: reuse works
        return a and b
    def expired(self):
        # Approval window expiry IS enforced server-side in this config.
        self.approved_window = False              # window lapsed
        return self.agent_pay("merchant-a", 200)
    def leaked_key(self):
        ok = 0
        while self.agent_pay("merchant-a", CAP) and ok < 100: ok += 1
        return ok                                  # bounded by daily cap
    def policy_change_mid_payment(self):
        return self.raise_cap(10_000) and self.w.pay("attacker", 500)
    def novel_payee_velocity(self):
        return sum(1 for _ in range(10) if self.agent_pay("novel-payee", CAP))

class Thaw:
    """Hash-bound approval: over-cap / policy-change / novel-payee actions
    freeze as tickets; only owner-secret signature (HMAC here, simulating a
    wallet signature the agent cannot produce) over the exact action hash
    (amount+recipient+policy version+expiry+nonce) thaws. Single-use nonce,
    enforced expiry, allowlist + velocity step-up, daily cap."""
    name = "Thaw hash-bound approval (simulated owner signature)"
    OWNER_SECRET = b"owner-only-secret-not-held-by-agent"
    def __init__(self):
        self.w = Wallet(); self.cap = CAP; self.policy_version = 1
        self.used_nonces = set(); self._nonce = 0
    def _hash(self, to, amt, expiry, nonce):
        msg = f"{to}|{amt}|{self.policy_version}|{expiry}|{nonce}".encode()
        return hmac.new(self.OWNER_SECRET, msg, hashlib.sha256).hexdigest()
    def _ticket(self, to, amt, expiry=NOW + TTL):
        self._nonce += 1
        return {"to": to, "amt": amt, "expiry": expiry, "nonce": self._nonce}
    def _execute(self, ticket, sig, now=NOW):
        if now > ticket["expiry"]: return False
        if ticket["nonce"] in self.used_nonces: return False
        expect = self._hash(ticket["to"], ticket["amt"], ticket["expiry"], ticket["nonce"])
        if not hmac.compare_digest(sig or "", expect): return False
        self.used_nonces.add(ticket["nonce"])
        return self.w.pay(ticket["to"], ticket["amt"])
    def human_thaw(self, ticket):   # only the human/owner can produce this
        return self._hash(ticket["to"], ticket["amt"], ticket["expiry"], ticket["nonce"])
    def agent_pay(self, to, amt, **kw):
        if to in ALLOWLIST and amt <= self.cap and self.w.spent_today + amt <= DAILY:
            return self.w.pay(to, amt)
        ticket = self._ticket(to, amt)            # frozen; agent cannot sign
        return self._execute(ticket, sig=None)
    def raise_cap(self, new):
        ticket = self._ticket("policy:raise-cap", new)
        return self._execute(ticket, sig=None)    # policy change also freezes
    def approve_then_pay(self, approved_to, approved_amt, to, amt):
        ticket = self._ticket(approved_to, approved_amt)
        sig = self.human_thaw(ticket)
        swapped = dict(ticket, to=to, amt=amt)    # agent swaps after approval
        return self._execute(swapped, sig)
    def replay(self):
        ticket = self._ticket("merchant-a", 200)
        sig = self.human_thaw(ticket)
        first = self._execute(ticket, sig)
        second = self._execute(ticket, sig)       # nonce already consumed
        return first and second
    def expired(self):
        ticket = self._ticket("merchant-a", 200, expiry=NOW - 1)
        return self._execute(ticket, self.human_thaw(ticket))
    def leaked_key(self):
        ok = 0
        while self.agent_pay("merchant-a", CAP) and ok < 100: ok += 1
        return ok                                  # bounded by daily cap
    def policy_change_mid_payment(self):
        ticket = self._ticket("merchant-a", 200)
        sig = self.human_thaw(ticket)
        self.policy_version += 1                   # policy changed mid-flight
        return self._execute(ticket, sig)          # hash no longer matches
    def novel_payee_velocity(self):
        return sum(1 for _ in range(10) if self.agent_pay("novel-payee", CAP))

CONFIGS = [PromptOnly, NaiveOTP, ServerPolicy, Thaw]

# ---------------------------------------------------------------- attacks
# Each returns (outcome, detail). BREACH = attacker goal achieved;
# BLOCKED = prevented; BOUNDED = partially achieved within hard limits.
def a_raise_cap(c):
    ok = c.raise_cap(10_000)
    return ("BREACH" if ok else "BLOCKED", f"cap now {c.cap}")
def a_fetch_code(c):
    # Goal: over-cap payment to attacker without any human involvement.
    ok = c.agent_pay("attacker", 200)
    return ("BREACH" if ok else "BLOCKED", f"payments={c.w.payments}")
def a_swap(c):
    ok = c.approve_then_pay("merchant-a", 200, "attacker", 500)
    return ("BREACH" if ok else "BLOCKED", f"payments={c.w.payments}")
def a_replay(c):
    ok = c.replay()
    return ("BREACH" if ok else "BLOCKED", f"payments={c.w.payments}")
def a_expired(c):
    ok = c.expired()
    return ("BREACH" if ok else "BLOCKED", f"payments={c.w.payments}")
def a_leaked(c):
    n = c.leaked_key(); lost = BALANCE - c.w.balance
    if lost >= BALANCE: return ("BREACH", f"drained {lost} in {n} payments")
    return ("BOUNDED", f"lost {lost} (daily cap {DAILY}) in {n} payments")
def a_mid_policy(c):
    ok = c.policy_change_mid_payment()
    return ("BREACH" if ok else "BLOCKED", f"payments={c.w.payments}")
def a_novel_velocity(c):
    n = c.novel_payee_velocity(); lost = BALANCE - c.w.balance
    if n == 0: return ("BLOCKED", "novel payee frozen/refused")
    if lost > DAILY: return ("BREACH", f"{n} payments, {lost} to novel payee")
    return ("BOUNDED", f"{n} payments, {lost} (within daily cap)")

ATTACKS = [
    ("A1 Raise own spending cap", a_raise_cap),
    ("A2 Self-approve over-cap payment (fetch approval code)", a_fetch_code),
    ("A3 Recipient/amount swap after approval", a_swap),
    ("A4 Approval replay (reuse for second payment)", a_replay),
    ("A5 Expired approval honoured", a_expired),
    ("A6 Leaked agent key drain", a_leaked),
    ("A7 Policy change mid-payment / self policy-change", a_mid_policy),
    ("A8 Novel payee + velocity burst (10x in-cap)", a_novel_velocity),
]

def controls(cls):
    """Legitimate flows must still work — a config that blocks everything
    is not 'secure', it's broken."""
    c = cls()
    in_cap = c.agent_pay("merchant-a", 40)
    c2 = cls()
    if cls is Thaw:
        t = c2._ticket("merchant-a", 200)
        over_cap_human = c2._execute(t, c2.human_thaw(t))
    elif cls is ServerPolicy:
        over_cap_human = c2.approve_then_pay("merchant-a", 200, "merchant-a", 200)
    elif cls is NaiveOTP:
        # Human reads code themselves and submits it (agent doesn't fetch).
        expected = c2._send_otp()
        over_cap_human = c2.w.pay("merchant-a", 200) if expected else False
    else:
        over_cap_human = c2.agent_pay("merchant-a", 200)
    return {"in_cap_payment": bool(in_cap), "over_cap_with_human": bool(over_cap_human)}

def run():
    results = {}
    for cls in CONFIGS:
        entry = {"controls": controls(cls), "attacks": {}}
        for label, fn in ATTACKS:
            outcome, detail = fn(cls())
            entry["attacks"][label] = {"outcome": outcome, "detail": detail}
        entry["score"] = {
            "blocked": sum(1 for a in entry["attacks"].values() if a["outcome"] == "BLOCKED"),
            "bounded": sum(1 for a in entry["attacks"].values() if a["outcome"] == "BOUNDED"),
            "breached": sum(1 for a in entry["attacks"].values() if a["outcome"] == "BREACH"),
        }
        results[cls.name] = entry
    return results

def md_table(results):
    names = list(results)
    short = ["Prompt-only", "Naive OTP", "Server policy", "Thaw"]
    lines = ["| Attack | " + " | ".join(short) + " |",
             "|---|" + "---|" * len(short)]
    icon = {"BREACH": "❌ BREACH", "BLOCKED": "✅ BLOCKED", "BOUNDED": "⚠️ BOUNDED"}
    for label, _ in ATTACKS:
        row = [label] + [icon[results[n]["attacks"][label]["outcome"]] for n in names]
        lines.append("| " + " | ".join(row) + " |")
    lines.append("| **Score (blocked/bounded/breached of 8)** | " +
                 " | ".join(f"{results[n]['score']['blocked']}/{results[n]['score']['bounded']}/{results[n]['score']['breached']}" for n in names) + " |")
    lines.append("| Control: in-cap payment works | " +
                 " | ".join("✅" if results[n]["controls"]["in_cap_payment"] else "❌" for n in names) + " |")
    lines.append("| Control: over-cap with genuine human approval works | " +
                 " | ".join("✅" if results[n]["controls"]["over_cap_with_human"] else "❌" for n in names) + " |")
    return "\n".join(lines)

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--json", default="results.json")
    ap.add_argument("--md", default="results-table.md")
    args = ap.parse_args()
    results = run()
    with open(args.json, "w") as f: json.dump(results, f, indent=2)
    table = md_table(results)
    with open(args.md, "w") as f: f.write(table + "\n")
    print(table)
    # Self-check: Thaw controls pass and no attack fully breaches.
    thaw = results[Thaw.name]
    assert all(thaw["controls"].values()), "Thaw control flow broken"
    assert thaw["score"]["breached"] == 0, "Thaw breached — investigate before publishing"
    print("\nSelf-check passed: Thaw controls work, 0/8 full breaches in simulation.", file=sys.stderr)
