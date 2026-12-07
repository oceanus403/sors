"""Independent exact reference for the Sors quadratic market maker (docs/PROTOCOL.md sections 1-5).

Python 3 standard library only. Every quantity is an ``int`` or a ``fractions.Fraction``; nothing
uses floating point. The projection is computed by exhaustive active-set enumeration with an
explicit KKT check, and the potential by direct evaluation of the objective at the maximizer.
Neither uses the sorted running-sum algorithm or the closed form of ``crates/sors-math``.

Errors are raised as ``MathError(variant)`` where ``variant`` is the name of the corresponding
``sors_math::MathError`` variant. Validation order (first failure wins) is part of the
cross-language contract and mirrors the Rust crate.
"""

from fractions import Fraction
from itertools import combinations
import math

MIN_ATOMS = 2
MAX_ATOMS = 8
MIN_B = 1_000_000
MAX_B = 1_000_000_000_000
MAX_QUANTITY = 1_000_000_000_000
MAX_FEE_BPS = 100
BPS_DENOMINATOR = 10_000


class MathError(Exception):
    def __init__(self, variant):
        super().__init__(variant)
        self.variant = variant


def _validate_n(n):
    if not MIN_ATOMS <= n <= MAX_ATOMS:
        raise MathError("InvalidOutcomeCount")


def _validate_b(b):
    if not MIN_B <= b <= MAX_B:
        raise MathError("InvalidLiquidity")


def _validate_q_bounds(q):
    if any(abs(x) > MAX_QUANTITY for x in q):
        raise MathError("InvalidQuantity")


def _validate_market(q, b):
    _validate_n(len(q))
    _validate_b(b)
    _validate_q_bounds(q)


def _ceil(x):
    """Mathematical ceiling of a Fraction (``math.ceil`` is exact on Fractions)."""
    return math.ceil(Fraction(x))


def _floor(x):
    return math.floor(Fraction(x))


def projection(q, b):
    """Euclidean projection of ``q / b`` onto the probability simplex.

    Enumerates every nonempty active set S. For S the stationarity condition gives the common
    threshold ``tau = (sum_S q - b) / |S|`` and ``p_i = (q_i - tau) / b`` on S, zero elsewhere.
    S is accepted iff the KKT conditions hold: ``q_i >= tau`` on S (primal feasibility) and
    ``q_i <= tau`` off S (dual feasibility). The projection is unique, so every accepted S must
    produce the same vector.
    """
    _validate_market(q, b)
    n = len(q)
    found = None
    for size in range(1, n + 1):
        for active in combinations(range(n), size):
            members = set(active)
            tau = Fraction(sum(q[i] for i in active) - b, size)
            if any(q[i] < tau for i in active):
                continue
            if any(q[i] > tau for i in range(n) if i not in members):
                continue
            p = [Fraction(q[i]) - tau if i in members else Fraction(0) for i in range(n)]
            p = [x / b for x in p]
            if found is None:
                found = p
            elif found != p:
                raise AssertionError("non-unique projection")
    assert found is not None, "KKT system has no solution"
    assert sum(found) == 1 and all(x >= 0 for x in found)
    return found


def _objective(q, b, p):
    return sum(Fraction(qi) * pi for qi, pi in zip(q, p)) - Fraction(b, 2) * sum(pi * pi for pi in p)


def potential(q, b):
    """``C(q) = max_{p in simplex} q.p - (b/2) sum p_i^2`` as an exact Fraction, plus support size."""
    p = projection(q, b)
    value = _objective(q, b, p)
    # Sanity: the maximizer beats every vertex and the barycenter.
    n = len(q)
    for i in range(n):
        assert value >= Fraction(q[i]) - Fraction(b, 2)
    assert value >= _objective(q, b, [Fraction(1, n)] * n)
    k = sum(1 for x in p if x > 0)
    return value, k, p


def prices(q, b):
    """Rational prices over the common denominator ``k * b`` (k = number of positive prices)."""
    _value, k, p = potential(q, b)
    denominator = k * b
    numerators = []
    for x in p:
        scaled = x * denominator
        assert scaled.denominator == 1
        numerators.append(int(scaled))
    assert sum(numerators) == denominator
    return numerators, denominator


def potential_rational(q, b):
    """Reduced ``C(q) = numerator / denominator`` and the support size k."""
    value, k, _p = potential(q, b)
    # The protocol form N / (2 b k) must be an exact representation.
    assert (value * 2 * b * k).denominator == 1
    return value.numerator, value.denominator, k


def fee(gross, fee_bps):
    if not 0 <= fee_bps <= MAX_FEE_BPS:
        raise MathError("InvalidFee")
    return _ceil(Fraction(abs(gross) * fee_bps, BPS_DENOMINATOR))


def quote_trade(q, l, b, fee_bps, mask, amount, side):
    """Exact buy/sell quote. Returns dict(gross, fee, cash, q_next, l_next)."""
    n = len(q)
    _validate_n(n)
    if len(l) != n:
        raise MathError("InvalidOutcomeCount")
    _validate_b(b)
    if not 0 <= fee_bps <= MAX_FEE_BPS:
        raise MathError("InvalidFee")
    _validate_q_bounds(q)
    if any(not 0 <= x <= MAX_QUANTITY for x in l):
        raise MathError("LiabilityBound")
    selected = [i for i in range(16) if mask >> i & 1]
    if not selected or any(i >= n for i in selected) or len(selected) == n:
        raise MathError("InvalidMask")
    if not 1 <= amount <= MAX_QUANTITY:
        raise MathError("InvalidAmount")
    if side not in ("buy", "sell"):
        raise ValueError(side)
    sign = 1 if side == "buy" else -1
    q_next = list(q)
    l_next = list(l)
    for i in selected:
        q_next[i] = q[i] + sign * amount
        l_next[i] = l[i] + sign * amount
        if abs(q_next[i]) > MAX_QUANTITY:
            raise MathError("InvalidQuantity")
        if not 0 <= l_next[i] <= MAX_QUANTITY:
            raise MathError("LiabilityBound")
    old, _, _ = potential(q, b)
    new, _, _ = potential(q_next, b)
    gross = _ceil(new - old)
    if gross == 0 or (gross > 0) != (side == "buy"):
        raise MathError("ZeroQuote")
    f = fee(gross, fee_bps)
    if side == "buy":
        cash = gross + f
    else:
        cash = -gross - f
        if cash <= 0:
            raise MathError("ZeroPayout")
    return {"gross": gross, "fee": f, "cash": cash, "q_next": q_next, "l_next": l_next}


def reserve_bound(b, n):
    """``R = ceil(b (n-1) / (2n))``."""
    _validate_n(n)
    _validate_b(b)
    return _ceil(Fraction(b * (n - 1), 2 * n))


def winner_index(strikes, price):
    """Atom whose half-open price interval contains ``price`` (PROTOCOL section 1 partition)."""
    _validate_n(len(strikes) + 1)
    if strikes[0] <= 0 or any(lo >= hi for lo, hi in zip(strikes, strikes[1:])):
        raise MathError("InvalidStrikes")
    if price <= strikes[0]:
        return 0
    for i in range(1, len(strikes)):
        if strikes[i - 1] < price <= strikes[i]:
            return i
    assert price > strikes[-1]
    return len(strikes)


def quote_lp_exit(vault, winning_supply, lp_supply, shares):
    """``floor((V - W) * s / T)``."""
    if shares == 0 or shares > lp_supply:
        raise MathError("InvalidAmount")
    if vault < winning_supply:
        raise MathError("InsufficientReserve")
    return _floor(Fraction((vault - winning_supply) * shares, lp_supply))
