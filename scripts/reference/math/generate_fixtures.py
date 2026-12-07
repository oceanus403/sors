#!/usr/bin/env python3
"""Generate the exact cross-language math fixtures in tests/fixtures/math/.

Usage:
    python3 scripts/reference/math/generate_fixtures.py          # (re)write fixtures
    python3 scripts/reference/math/generate_fixtures.py --check  # fail if committed files differ

Output is byte-for-byte deterministic: inputs come from fixed lists and a hand-written
SplitMix64 generator with fixed seeds (no dependence on Python's ``random`` module, hash seeds,
dict ordering of external data or the platform). All integers are emitted as decimal strings
except ``fee_bps``, ``mask``, ``n``, ``k``, ``winner`` and ``version``.
"""

import json
import sys
from pathlib import Path

sys.dont_write_bytecode = True

import sors_reference as ref  # noqa: E402
from sors_reference import MathError, MAX_QUANTITY as Q, MIN_B, MAX_B  # noqa: E402

ROOT = Path(__file__).resolve().parents[3]
OUT = ROOT / "tests" / "fixtures" / "math"
U64_MAX = (1 << 64) - 1
I64_MIN, I64_MAX = -(1 << 63), (1 << 63) - 1
VERSION = 1


class SplitMix64:
    def __init__(self, seed):
        self.state = seed & U64_MAX

    def next(self):
        self.state = (self.state + 0x9E3779B97F4A7C15) & U64_MAX
        z = self.state
        z = ((z ^ (z >> 30)) * 0xBF58476D1CE4E5B9) & U64_MAX
        z = ((z ^ (z >> 27)) * 0x94D049BB133111EB) & U64_MAX
        return z ^ (z >> 31)

    def below(self, bound):
        """Uniform integer in [0, bound) by rejection sampling."""
        assert 0 < bound <= 1 << 64
        limit = (1 << 64) - (1 << 64) % bound
        while True:
            x = self.next()
            if x < limit:
                return x % bound

    def range(self, lo, hi):
        """Uniform integer in [lo, hi]."""
        return lo + self.below(hi - lo + 1)

    def log_uniform(self, lo, hi):
        """Integer in [lo, hi] spread over decimal magnitudes."""
        digits_lo, digits_hi = len(str(lo)), len(str(hi))
        d = self.range(digits_lo, digits_hi)
        return self.range(max(lo, 10 ** (d - 1)), min(hi, 10**d - 1))


def s(x):
    return str(x)


def strs(xs):
    return [str(x) for x in xs]


def outcome(case, fn):
    try:
        case["expect"] = fn()
    except MathError as e:
        case["error"] = e.variant
    return case


# ---------------------------------------------------------------- trades

def trade_case(name, b, fee_bps, q, l, mask, amount, side):
    assert 0 <= fee_bps <= 0xFFFF and 0 <= mask <= 0xFFFF and 0 <= amount <= U64_MAX
    assert all(I64_MIN <= x <= I64_MAX for x in q) and all(0 <= x <= U64_MAX for x in l)
    assert 0 <= b <= U64_MAX
    case = {
        "name": name,
        "b": s(b),
        "fee_bps": fee_bps,
        "q": strs(q),
        "l": strs(l),
        "mask": mask,
        "amount": s(amount),
        "side": side,
    }

    def run():
        r = ref.quote_trade(q, l, b, fee_bps, mask, amount, side)
        return {
            "gross": s(r["gross"]),
            "fee": s(r["fee"]),
            "cash": s(r["cash"]),
            "q_next": strs(r["q_next"]),
            "l_next": strs(r["l_next"]),
        }

    return outcome(case, run)


def gross_of(q, l, b, mask, amount, side):
    try:
        return ref.quote_trade(q, l, b, 0, mask, amount, side)["gross"]
    except MathError:
        return None


def trades():
    c = []
    B = 4_000_000
    z4 = [0] * 4
    # PROTOCOL section 7.
    c.append(trade_case("s7_buy", B, 0, z4, z4, 0b0001, 1_000_000, "buy"))
    c.append(trade_case("s7_sell", B, 0, [1_000_000, 0, 0, 0], [1_000_000, 0, 0, 0], 0b0001, 1_000_000, "sell"))
    c.append(trade_case("s7_buy_fee20", B, 20, z4, z4, 0b0001, 1_000_000, "buy"))
    c.append(trade_case("s7_sell_fee20", B, 20, [1_000_000, 0, 0, 0], [1_000_000, 0, 0, 0], 0b0001, 1_000_000, "sell"))

    # Every n, singleton and widest proper mask, both sides.
    for n in range(2, 9):
        z = [0] * n
        widest = (1 << (n - 1)) - 1
        c.append(trade_case(f"n{n}_buy_singleton", B, 20, z, z, 1, 1_000_000, "buy"))
        c.append(trade_case(f"n{n}_buy_widest", B, 20, z, z, widest, 1_000_000, "buy"))
        c.append(trade_case(f"n{n}_buy_last_atom", B, 20, z, z, 1 << (n - 1), 3_000_000, "buy"))
        held = [2_000_000] * n
        c.append(trade_case(f"n{n}_sell_singleton", B, 20, held, held, 1, 1_000_000, "sell"))
        c.append(trade_case(f"n{n}_sell_widest", B, 20, held, held, widest, 1_000_000, "sell"))
        mixed = [(-1) ** i * 1_500_000 * (i + 1) for i in range(n)]
        top = max(range(n), key=lambda i: mixed[i])
        c.append(trade_case(f"n{n}_buy_mixed_sign_top", B, 50, mixed, [3_000_000 * n] * n, 1 << top, 2_500_000, "buy"))
        c.append(trade_case(f"n{n}_sell_mixed_sign_pair", B, 50, mixed, [3_000_000 * n] * n, 1 << top | 1, 2_500_000, "sell"))

    # Extreme bounds.
    for b in (MIN_B, MAX_B):
        for n in (2, 8):
            z = [0] * n
            c.append(trade_case(f"max_amount_buy_n{n}_b{b}", b, 100, z, z, 1, Q, "buy"))
            full = [Q] + [0] * (n - 1)
            c.append(trade_case(f"max_amount_sell_n{n}_b{b}", b, 100, full, full, 1, Q, "sell"))
            edge = [Q, -Q] + [0] * (n - 3) + [Q - 1] if n > 2 else [Q, -Q]
            edge_l = [Q, 0] + [0] * (n - 3) + [Q - 1] if n > 2 else [Q, 0]
            c.append(trade_case(f"edge_buy_negative_n{n}_b{b}", b, 100, edge, edge_l, 0b10, Q, "buy"))
            c.append(trade_case(f"edge_buy_top_n{n}_b{b}", b, 100, edge, edge_l, 1 << (n - 1), 1, "buy"))
            c.append(trade_case(f"edge_sell_top_n{n}_b{b}", b, 100, edge, edge_l, 1, Q, "sell"))
    c.append(trade_case("all_negative_max_buy_widest_n8", MAX_B, 100, [-Q] * 8, [0] * 8, 0x7F, Q, "buy"))
    c.append(trade_case("all_max_sell_widest_n8", MAX_B, 100, [Q] * 8, [Q] * 8, 0xFE, Q, "sell"))

    # Ties at the support boundary and inside it.
    tie = [5_000_000, 5_000_000, 1_000_000, 1_000_000]
    c.append(trade_case("tie_buy_one_of_top_pair", B, 0, tie, tie, 0b0001, 1, "buy"))
    c.append(trade_case("tie_buy_top_pair", B, 0, tie, tie, 0b0011, 500_000, "buy"))
    c.append(trade_case("tie_sell_lower_pair", B, 0, tie, tie, 0b1100, 1_000_000, "sell"))
    boundary = [3_000_000, 1_000_000, 1_000_000, -9_000_000]  # atom 3 exactly at the threshold
    c.append(trade_case("tie_boundary_buy_zero_price_atom", B, 0, boundary, [9_000_000] * 4, 0b1000, 1, "buy"))

    # Prices exactly zero/one.
    one = [10_000_000, 0, 0]
    l_one = [10_000_000, 1_000, 1_000]
    c.append(trade_case("price_one_buy_exact_amount", MIN_B, 0, one, l_one, 0b001, 1_000, "buy"))
    c.append(trade_case("price_one_sell_exact_amount", MIN_B, 0, one, l_one, 0b001, 1_000, "sell"))
    c.append(trade_case("price_zero_buy_rejected", MIN_B, 0, one, l_one, 0b010, 1, "buy"))
    c.append(trade_case("price_zero_sell_rejected", MIN_B, 0, one, l_one, 0b010, 1_000, "sell"))
    c.append(trade_case("price_zero_union_buy_rejected", MIN_B, 20, one, l_one, 0b110, 1_000, "buy"))
    c.append(trade_case("price_zero_buy_crosses_into_support", MIN_B, 0, one, l_one, 0b010, 9_000_001, "buy"))
    c.append(trade_case("price_one_sell_leaves_support", MIN_B, 0, one, [10_000_000, 0, 0], 0b001, 10_000_000, "sell"))

    # Zero gross from rounding a small sell toward zero; smallest buy rounds up to 1.
    c.append(trade_case("sell_one_unit_rounds_to_zero", B, 0, [1, 1], [1, 1], 0b01, 1, "sell"))
    c.append(trade_case("buy_one_unit_rounds_up", B, 0, [0, 0], [0, 0], 0b01, 1, "buy"))
    c.append(trade_case("buy_one_unit_rounds_up_fee", B, 100, [0, 0], [0, 0], 0b01, 1, "buy"))

    # Sell with gross -1: net payout 0 with any positive fee.
    for amount in range(1, 10):
        g = gross_of([amount, 0], [amount, 0], B, 0b01, amount, "sell")
        if g == -1:
            c.append(trade_case("sell_gross_minus_one_fee0", B, 0, [amount, 0], [amount, 0], 0b01, amount, "sell"))
            c.append(trade_case("sell_net_zero_payout", B, 1, [amount, 0], [amount, 0], 0b01, amount, "sell"))
            break
    else:
        raise AssertionError("no gross=-1 sell found")

    # Fee rounding: gross is exactly the amount when the price stays one.
    for fee_bps, amount in ((1, 10_000), (1, 10_001), (1, 9_999), (100, 100), (100, 101), (100, 99), (20, 500), (20, 501), (7, 1), (0, 12_345)):
        c.append(trade_case(f"fee_round_buy_bps{fee_bps}_gross{amount}", MIN_B, fee_bps, one, l_one, 0b001, amount, "buy"))
        c.append(trade_case(f"fee_round_sell_bps{fee_bps}_gross{amount}", MIN_B, fee_bps, one, l_one, 0b001, amount, "sell"))

    # Malformed inputs.
    c.append(trade_case("mask_zero", B, 0, z4, z4, 0, 1, "buy"))
    c.append(trade_case("mask_all", B, 0, z4, z4, 0b1111, 1, "buy"))
    c.append(trade_case("mask_all_sell", B, 0, [5] * 4, [5] * 4, 0b1111, 1, "sell"))
    c.append(trade_case("mask_bit_outside_n", B, 0, z4, z4, 0b1_0000, 1, "buy"))
    c.append(trade_case("mask_valid_plus_outside_bit", B, 0, z4, z4, 0b1_0001, 1, "buy"))
    c.append(trade_case("mask_u16_max", B, 0, z4, z4, 0xFFFF, 1, "buy"))
    c.append(trade_case("mask_n8_bit8", B, 0, [0] * 8, [0] * 8, 0x100, 1, "buy"))
    c.append(trade_case("mask_n8_all", B, 0, [0] * 8, [0] * 8, 0xFF, 1, "buy"))
    c.append(trade_case("amount_zero", B, 0, z4, z4, 1, 0, "buy"))
    c.append(trade_case("amount_above_max", B, 0, z4, z4, 1, Q + 1, "buy"))
    c.append(trade_case("amount_u64_max", B, 0, z4, z4, 1, U64_MAX, "sell"))
    c.append(trade_case("fee_101", B, 101, z4, z4, 1, 1, "buy"))
    c.append(trade_case("fee_u16_max", B, 0xFFFF, z4, z4, 1, 1, "buy"))
    c.append(trade_case("fee_max_100", B, 100, z4, z4, 1, 1_000_000, "buy"))
    c.append(trade_case("b_zero", 0, 0, z4, z4, 1, 1, "buy"))
    c.append(trade_case("b_below_min", MIN_B - 1, 0, z4, z4, 1, 1, "buy"))
    c.append(trade_case("b_above_max", MAX_B + 1, 0, z4, z4, 1, 1, "buy"))
    c.append(trade_case("b_u64_max", U64_MAX, 0, z4, z4, 1, 1, "buy"))
    c.append(trade_case("n1", B, 0, [0], [0], 1, 1, "buy"))
    c.append(trade_case("n9", B, 0, [0] * 9, [0] * 9, 1, 1, "buy"))
    c.append(trade_case("l_length_mismatch", B, 0, z4, [0] * 3, 1, 1, "buy"))
    c.append(trade_case("q_above_bound", B, 0, [Q + 1, 0, 0, 0], z4, 0b0010, 1, "buy"))
    c.append(trade_case("q_below_bound", B, 0, [0, -Q - 1, 0, 0], z4, 0b0001, 1, "buy"))
    c.append(trade_case("q_i64_min", B, 0, [I64_MIN, 0, 0, 0], z4, 0b0010, 1, "buy"))
    c.append(trade_case("l_above_bound", B, 0, z4, [0, 0, Q + 1, 0], 0b0001, 1, "buy"))
    c.append(trade_case("l_u64_max", B, 0, z4, [U64_MAX, 0, 0, 0], 0b0010, 1, "sell"))
    c.append(trade_case("buy_q_overflow", B, 0, [Q, 0, 0, 0], [0, 0, 0, 0], 0b0001, 1, "buy"))
    c.append(trade_case("sell_q_underflow", B, 0, [-Q, 0, 0, 0], [5, 0, 0, 0], 0b0001, 1, "sell"))
    c.append(trade_case("sell_liability_underflow", B, 0, z4, z4, 0b0001, 1, "sell"))
    c.append(trade_case("sell_liability_underflow_second_atom", B, 0, z4, [5, 0, 0, 0], 0b0011, 5, "sell"))
    c.append(trade_case("buy_liability_overflow", B, 0, z4, [Q, 0, 0, 0], 0b0001, 1, "buy"))
    c.append(trade_case("buy_liability_reaches_max", B, 0, z4, [Q - 7, 0, 0, 0], 0b0001, 7, "buy"))
    # Precedence when several inputs are invalid.
    c.append(trade_case("precedence_n_before_b", 0, 101, [0], [0], 0, 0, "buy"))
    c.append(trade_case("precedence_l_len_before_b", 0, 101, z4, [0], 0, 0, "buy"))
    c.append(trade_case("precedence_b_before_fee", 0, 101, [Q + 1, 0, 0, 0], [Q + 1, 0, 0, 0], 0, 0, "buy"))
    c.append(trade_case("precedence_fee_before_q", B, 101, [Q + 1, 0, 0, 0], [Q + 1, 0, 0, 0], 0, 0, "buy"))
    c.append(trade_case("precedence_q_before_l", B, 0, [Q + 1, 0, 0, 0], [Q + 1, 0, 0, 0], 0, 0, "buy"))
    c.append(trade_case("precedence_l_before_mask", B, 0, z4, [Q + 1, 0, 0, 0], 0, 0, "buy"))
    c.append(trade_case("precedence_mask_before_amount", B, 0, z4, z4, 0, 0, "buy"))
    c.append(trade_case("precedence_amount_before_transition", B, 0, [Q, 0, 0, 0], z4, 1, 0, "buy"))
    c.append(trade_case("precedence_q_next_before_l_next", B, 0, [-Q, 0, 0, 0], [0, 0, 0, 0], 1, 1, "sell"))
    c.append(trade_case("precedence_lower_atom_first", B, 0, [0, -Q, 0, 0], [0, 5, 0, 0], 0b0011, 1, "sell"))

    # Seeded random cases.
    rng = SplitMix64(0x5053_4F52_5331)
    for idx in range(240):
        n = rng.range(2, 8)
        b = rng.log_uniform(MIN_B, MAX_B)
        scale = rng.log_uniform(1, Q)
        q = [rng.range(-scale, scale) for _ in range(n)]
        l = [rng.range(0, Q) if rng.below(4) else rng.range(0, scale) for _ in range(n)]
        mask = rng.range(1, (1 << n) - 2)
        amount = rng.log_uniform(1, Q)
        side = "buy" if rng.below(2) else "sell"
        fee_bps = rng.range(0, 100)
        c.append(trade_case(f"random_{idx:03}", b, fee_bps, q, l, mask, amount, side))
    return c


# ---------------------------------------------------------------- prices / potential

def market_inputs():
    m = []
    B = 4_000_000
    for n in range(2, 9):
        for b in (MIN_B, B, MAX_B):
            m.append((f"zero_n{n}_b{b}", b, [0] * n))
    m.append(("s7_initial", B, [0] * 4))
    m.append(("s7_after_buy", B, [1_000_000, 0, 0, 0]))
    m.append(("one_active", MIN_B, [10_000_000, 0, 0]))
    m.append(("one_active_exact_boundary", MIN_B, [1_000_000, 0, 0]))
    m.append(("one_active_just_inside", MIN_B, [999_999, 0, 0]))
    m.append(("two_active", B, [6_000_000, 5_000_000, -1_000_000, -2_000_000]))
    m.append(("tie_top", B, [5_000_000, 5_000_000, 1_000_000, 1_000_000]))
    m.append(("tie_all_equal_nonzero", B, [7_777_777] * 5))
    m.append(("tie_reversed_index", B, [1_000_000, 1_000_000, 5_000_000, 5_000_000]))
    m.append(("tie_at_threshold", B, [3_000_000, 1_000_000, 1_000_000, -9_000_000]))
    m.append(("negative_only", B, [-1_000_000, -2_000_000, -3_000_000]))
    m.append(("translation_base", B, [3_000_000, -2_000_000, 500_000]))
    m.append(("translation_shift", B, [4_000_000, -1_000_000, 1_500_000]))
    for b in (MIN_B, MAX_B):
        m.append((f"extreme_mixed_n8_b{b}", b, [Q, -Q, 0, 0, 0, 0, 0, Q - 1]))
        m.append((f"extreme_all_max_n8_b{b}", b, [Q] * 8))
        m.append((f"extreme_all_min_n8_b{b}", b, [-Q] * 8))
        m.append((f"extreme_alternating_n8_b{b}", b, [Q if i % 2 == 0 else -Q for i in range(8)]))
        m.append((f"extreme_n2_b{b}", b, [Q, -Q]))
        m.append((f"extreme_near_tie_n8_b{b}", b, [Q - i for i in range(8)]))
    rng = SplitMix64(0x5052_4943_4553)
    for idx in range(80):
        n = rng.range(2, 8)
        b = rng.log_uniform(MIN_B, MAX_B)
        scale = rng.log_uniform(1, Q)
        q = [rng.range(-scale, scale) for _ in range(n)]
        m.append((f"random_{idx:03}", b, q))
    # Malformed.
    m.append(("n1", B, [0]))
    m.append(("n9", B, [0] * 9))
    m.append(("n0", B, []))
    m.append(("q_above_bound", B, [Q + 1, 0]))
    m.append(("q_below_bound", B, [0, -Q - 1]))
    m.append(("b_below_min", MIN_B - 1, [0, 0]))
    m.append(("b_above_max", MAX_B + 1, [0, 0]))
    m.append(("precedence_n_before_b", 0, [Q + 1]))
    m.append(("precedence_b_before_q", 0, [Q + 1, 0]))
    return m


def prices():
    out = []
    for name, b, q in market_inputs():
        case = {"name": name, "b": s(b), "q": strs(q)}

        def run(b=b, q=q):
            nums, den = ref.prices(q, b)
            return {"numerators": strs(nums), "denominator": s(den)}

        out.append(outcome(case, run))
    return out


def potentials():
    out = []
    for name, b, q in market_inputs():
        case = {"name": name, "b": s(b), "q": strs(q)}

        def run(b=b, q=q):
            num, den, k = ref.potential_rational(q, b)
            return {"numerator": s(num), "denominator": s(den), "k": k}

        out.append(outcome(case, run))
    return out


# ---------------------------------------------------------------- reserve / winner / lp exit

def reserves():
    out = []

    def add(name, b, n):
        case = {"name": name, "b": s(b), "n": n}
        out.append(outcome(case, lambda: {"reserve": s(ref.reserve_bound(b, n))}))

    for n in range(2, 9):
        for b in (MIN_B, MIN_B + 1, 4_000_000, 999_999_999_999, MAX_B):
            add(f"n{n}_b{b}", b, n)
    add("s7", 4_000_000, 4)
    add("n0", MIN_B, 0)
    add("n1", MIN_B, 1)
    add("n9", MIN_B, 9)
    add("b_zero", 0, 4)
    add("b_below_min", MIN_B - 1, 4)
    add("b_above_max", MAX_B + 1, 4)
    add("b_u64_max", U64_MAX, 4)
    add("precedence_n_before_b", 0, 1)
    return out


def winners():
    out = []

    def add(name, strikes, price):
        case = {"name": name, "strikes": strs(strikes), "price": s(price)}
        out.append(outcome(case, lambda: {"winner": ref.winner_index(strikes, price)}))

    k3 = [100, 200, 300]
    for price in (0, 1, 99, 100, 101, 199, 200, 201, 299, 300, 301, U64_MAX):
        add(f"three_strikes_price_{price}", k3, price)
    for price in (0, 1, 2, U64_MAX):
        add(f"single_strike_one_price_{price}", [1], price)
    k7 = [10 ** i for i in range(1, 8)]
    for price in (0, 10, 11, 10**4, 10**4 + 1, 10**7, 10**7 + 1, U64_MAX):
        add(f"seven_strikes_price_{price}", k7, price)
    for price in (U64_MAX - 1, U64_MAX):
        add(f"max_strike_price_{price}", [1, U64_MAX], price)
    add("no_strikes", [], 5)
    add("eight_strikes", list(range(1, 9)), 5)
    add("zero_strike", [0, 10], 5)
    add("equal_strikes", [10, 10], 5)
    add("decreasing_strikes", [20, 10], 5)
    add("decreasing_late", [1, 2, 3, 5, 4], 5)
    add("precedence_count_before_order", [0] * 8, 5)
    return out


def lp_exits():
    out = []

    def add(name, vault, winning, supply, shares):
        case = {"name": name, "vault": s(vault), "winning_supply": s(winning), "lp_supply": s(supply), "shares": s(shares)}
        out.append(outcome(case, lambda: {"payout": s(ref.quote_lp_exit(vault, winning, supply, shares))}))

    add("one_third_exact", 1_000, 400, 3, 1)
    add("one_third_floor", 1_000, 401, 3, 1)
    add("last_share_all_equity", 1_000, 401, 3, 3)
    add("two_of_three_floor", 1_000, 401, 3, 2)
    add("zero_equity", 1_000, 1_000, 10, 5)
    add("payout_floors_to_zero", 10, 9, 3, 1)
    add("canceled_no_winners", 1_500_000, 0, 1_500_000, 1)
    add("canceled_all", 1_500_000, 0, 1_500_000, 1_500_000)
    add("donation_residual", 1_500_123, 0, 1_500_000, 750_000)
    add("u64_max_product", U64_MAX, 0, U64_MAX, U64_MAX - 1)
    add("u64_max_all", U64_MAX, 0, U64_MAX, U64_MAX)
    add("u64_max_one_share", U64_MAX, 1, U64_MAX, 1)
    add("large_floor", U64_MAX, 12_345, 3, 2)
    add("zero_shares", 100, 0, 3, 0)
    add("shares_above_supply", 100, 0, 3, 4)
    add("zero_supply", 100, 0, 0, 1)
    add("zero_supply_zero_shares", 100, 0, 0, 0)
    add("vault_below_winning", 100, 101, 3, 1)
    add("precedence_shares_before_reserve", 100, 101, 3, 0)
    return out


def render(cases):
    lines = [json.dumps(c, separators=(", ", ": "), ensure_ascii=True) for c in cases]
    names = [c["name"] for c in cases]
    assert len(names) == len(set(names)), "duplicate case names"
    return '{"version": %d, "cases": [\n  %s\n]}\n' % (VERSION, ",\n  ".join(lines))


def main(argv):
    check = argv[1:] == ["--check"]
    if argv[1:] not in ([], ["--check"]):
        print(__doc__, file=sys.stderr)
        return 2
    files = {
        "trades.json": trades(),
        "prices.json": prices(),
        "potential.json": potentials(),
        "reserve.json": reserves(),
        "winner.json": winners(),
        "lp_exit.json": lp_exits(),
    }
    stale = []
    for fname, cases in files.items():
        text = render(cases)
        path = OUT / fname
        if check:
            if not path.exists() or path.read_text(encoding="ascii") != text:
                stale.append(fname)
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding="ascii", newline="\n")
        print(f"{fname}: {len(cases)} cases")
    if stale:
        print("stale fixtures: " + ", ".join(stale), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
