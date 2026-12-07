use crate::lmsr::Interval;
use crate::market::{ratio, Market, Model, Order};
use serde_json::{json, Value};
use sors_math::{winner_index, Side};
use std::{cmp::Ordering, collections::BTreeMap};

#[derive(Clone, Copy, Debug)]
struct Ratio(i128, i128);

impl Ratio {
    const ZERO: Self = Self(0, 1);

    fn compare(self, rhs: Self) -> Ordering {
        self.0
            .checked_mul(rhs.1)
            .unwrap()
            .cmp(&rhs.0.checked_mul(self.1).unwrap())
    }

    fn max(self, rhs: Self) -> Self {
        if self.compare(rhs).is_lt() {
            rhs
        } else {
            self
        }
    }

    fn json(self) -> Value {
        ratio(self.0, self.1)
    }
}

fn sum(prices: impl Iterator<Item = Interval>) -> Interval {
    prices.fold(Interval { lo: 0, hi: 0 }, |a, b| Interval {
        lo: a.lo.checked_add(b.lo).unwrap(),
        hi: a.hi.checked_add(b.hi).unwrap(),
    })
}

fn difference(a: Interval, b: Interval) -> Interval {
    Interval {
        lo: a.lo.checked_sub(b.hi).unwrap(),
        hi: a.hi.checked_sub(b.lo).unwrap(),
    }
}

fn absolute(a: Interval) -> Interval {
    Interval {
        lo: a.lo.max(-a.hi).max(0),
        hi: a.hi.max(-a.lo),
    }
}

#[derive(Clone, Debug)]
struct Coherence {
    atom_sum: Interval,
    atom_prices: Vec<Interval>,
    violations: [Interval; 4],
    den: i128,
}

impl Coherence {
    const METRICS: [&str; 4] = [
        "atom_sum_absolute_error",
        "max_negative_atom_price",
        "max_union_vs_atoms_absolute_error",
        "max_threshold_monotonicity_violation",
    ];

    fn new(prices: &[Interval], den: i128, catalog: &[u16], n: usize) -> Self {
        let all = (1 << n) - 1;
        let atom_prices: Vec<_> = catalog
            .iter()
            .zip(prices)
            .filter_map(|(mask, &p)| mask.is_power_of_two().then_some(p))
            .collect();
        let atom_sum = sum(atom_prices.iter().copied());
        let mut violations = [Interval { lo: 0, hi: 0 }; 4];
        violations[0] = absolute(difference(atom_sum, Interval { lo: den, hi: den }));
        let mut record = |idx: usize, v: Interval| {
            violations[idx].lo = violations[idx].lo.max(v.lo);
            violations[idx].hi = violations[idx].hi.max(v.hi);
        };
        for &a in &atom_prices {
            record(
                1,
                Interval {
                    lo: -a.hi,
                    hi: -a.lo,
                },
            );
        }
        for (&mask, &p) in catalog
            .iter()
            .zip(prices)
            .filter(|(m, _)| !m.is_power_of_two())
        {
            let implied = sum(atom_prices
                .iter()
                .enumerate()
                .filter_map(|(i, &a)| (mask & (1 << i) != 0).then_some(a)));
            record(2, absolute(difference(p, implied)));
        }
        for complement in [0, all] {
            let price_at = |i| {
                let mask = ((1u16 << i) - 1) ^ complement;
                prices[catalog.binary_search(&mask).unwrap()]
            };
            for j in 2..n {
                let later = price_at(j);
                for i in 1..j {
                    let earlier = price_at(i);
                    record(
                        3,
                        if complement == 0 {
                            difference(earlier, later)
                        } else {
                            difference(later, earlier)
                        },
                    );
                }
            }
        }
        Self {
            atom_sum,
            atom_prices,
            violations,
            den,
        }
    }

    fn json(&self) -> Value {
        json!({
            "atom_sum": interval(self.atom_sum, self.den),
            "atom_prices_in_winner_order": self.atom_prices.iter().map(|&p| interval(p, self.den)).collect::<Vec<_>>(),
            "violations": Self::METRICS.into_iter().zip(self.violations.map(|v| interval(v, self.den))).collect::<BTreeMap<_, _>>(),
        })
    }
}

fn interval(x: Interval, den: i128) -> Value {
    json!({ "lo": ratio(x.lo, den), "hi": ratio(x.hi, den) })
}

struct Slippage {
    count: usize,
    max_lo: Ratio,
    max_hi: Ratio,
}

impl Slippage {
    fn new(lo: Ratio, hi: Ratio) -> Self {
        Self {
            count: 0,
            max_lo: lo,
            max_hi: hi,
        }
    }

    fn record(&mut self, lo: Ratio, hi: Ratio) {
        self.count += 1;
        self.max_lo = self.max_lo.max(lo);
        self.max_hi = self.max_hi.max(hi);
    }
}

pub struct Run {
    pub accepted: Vec<bool>,
    pub json: Value,
}

pub fn run(
    model: Model,
    n: usize,
    catalog: &[u16],
    strikes: &[u64],
    terminal_prices: &[u64],
    orders: &[Order],
    fee_bps: u16,
) -> Run {
    let mut market = Market::new(model, n, catalog);
    let (mut prices, mut den) = market.quote_prices();
    let initial = Coherence::new(&prices, den, catalog, n);
    let mut coherence = initial.clone();
    let mut max_violations = [(Ratio::ZERO, Ratio::ZERO); 4];
    let mut accepted = Vec::new();
    let mut rejected = BTreeMap::new();
    let mut slippage = BTreeMap::new();
    let (mut peak_vault, mut peak_reservation) = market.locked();
    let mut gross_notional = 0u128;
    let mut worst_loss = 0i128;
    for &order in orders {
        match market.execute(order, fee_bps) {
            Ok(quote) => {
                accepted.push(true);
                let index = catalog.binary_search(&order.mask).unwrap();
                let p = prices[index];
                let a = i128::from(order.amount);
                let gross = quote.gross.unsigned_abs();
                gross_notional = gross_notional.checked_add(gross).unwrap();
                let cash = i128::try_from(gross).unwrap().checked_mul(den).unwrap();
                let lo = p.lo.checked_mul(a).unwrap();
                let hi = p.hi.checked_mul(a).unwrap();
                let (side, lo, hi) = match order.side {
                    Side::Buy => (
                        "buy",
                        cash.checked_sub(hi).unwrap(),
                        cash.checked_sub(lo).unwrap(),
                    ),
                    Side::Sell => (
                        "sell",
                        lo.checked_sub(cash).unwrap(),
                        hi.checked_sub(cash).unwrap(),
                    ),
                };
                let rate_den = den.checked_mul(a).unwrap();
                let lo = Ratio(lo, rate_den);
                let hi = Ratio(hi, rate_den);
                slippage
                    .entry((side, order.amount))
                    .or_insert_with(|| Slippage::new(lo, hi))
                    .record(lo, hi);
            }
            Err(reason) => {
                accepted.push(false);
                *rejected.entry(format!("{reason:?}")).or_insert(0u64) += 1;
            }
        }
        (prices, den) = market.quote_prices();
        coherence = Coherence::new(&prices, den, catalog, n);
        for ((lo, hi), violation) in max_violations.iter_mut().zip(coherence.violations) {
            *lo = lo.max(Ratio(violation.lo, den));
            *hi = hi.max(Ratio(violation.hi, den));
        }
        let (vault, reserved) = market.locked();
        peak_vault = peak_vault.max(vault);
        peak_reservation = peak_reservation.max(reserved);
        for winner in 0..u8::try_from(n).unwrap() {
            let (wealth, _) = market.settlement(winner);
            let loss = loss_before_fees(&market, wealth);
            assert!(market.can_cover_loss(loss));
            worst_loss = worst_loss.max(loss);
        }
    }
    for ((lo, hi), v) in max_violations.iter_mut().zip(initial.violations) {
        *lo = lo.max(Ratio(v.lo, initial.den));
        *hi = hi.max(Ratio(v.hi, initial.den));
    }
    let terminal: Vec<_> = terminal_prices.iter().map(|&price| {
        let winner = winner_index(strikes, price).unwrap();
        let (wealth, payout) = market.settlement(winner);
        json!({
            "price": price, "winner": winner, "claim_payout": payout,
            "lp_wealth": wealth, "lp_pnl": i128::from(wealth).checked_sub(i128::from(market.reserve())).unwrap(),
            "lp_loss_before_fees": loss_before_fees(&market, wealth),
        })
    }).collect();
    let (vault, reserved) = market.locked();
    let acceptance = accepted.iter().filter(|&&ok| ok).count();
    let max_terminal_payout = (0..u8::try_from(n).unwrap())
        .map(|w| market.settlement(w).1)
        .max()
        .unwrap();
    let json = json!({
        "accepted": acceptance,
        "attempted": orders.len(),
        "rejection_counts": rejected,
        "acceptance_rate": ratio(i128::try_from(acceptance).unwrap(), i128::try_from(orders.len().max(1)).unwrap()),
        "gross_cash_flow": market.gross_cash(),
        "gross_notional": gross_notional,
        "fee_income": market.fees(),
        "signed_ceiling_rounding_gain": market.rounding(),
        "terminal_by_winner": terminal,
        "worst_lp_loss_before_fees_across_path_and_winners": worst_loss,
        "capital": {
            "end_vault_locked": vault, "peak_vault_locked": peak_vault,
            "end_reserved_liability_within_pools": reserved, "peak_reserved_liability_within_pools": peak_reservation,
            "end_max_payout_across_common_winners": max_terminal_payout,
        },
        "coherence": {
            "initial": initial.json(), "end": coherence.json(),
            "max_across_path": Coherence::METRICS.into_iter().zip(max_violations.map(|(lo,hi)| json!({ "lo": lo.json(), "hi": hi.json() }))).collect::<BTreeMap<_,_>>(),
        },
        "slippage_by_size": slippage.into_iter().map(|((side, amount), v)| json!({
            "side": side, "quantity": amount, "fills": v.count,
            "max_adverse_price_difference": { "lo": v.max_lo.json(), "hi": v.max_hi.json() },
        })).collect::<Vec<_>>()
    });
    Run { accepted, json }
}

fn loss_before_fees(market: &Market, wealth: u64) -> i128 {
    i128::from(market.reserve())
        .checked_add(i128::from(market.fees()))
        .unwrap()
        .checked_sub(i128::from(wealth))
        .unwrap()
}

pub fn depth(model: Model, n: usize, catalog: &[u16]) -> u64 {
    let at_start = Market::new(model, n, catalog);
    let (prices, den) = at_start.quote_prices();
    let p = prices[0]; // First catalog mask is singleton 0.
    let meets_impact = |qty| {
        let Some((post, d)) = at_start.singleton_buy_prices(qty) else {
            return false;
        };
        let impact = Ratio(
            post.hi
                .checked_mul(den)
                .unwrap()
                .checked_sub(p.lo.checked_mul(d).unwrap())
                .unwrap(),
            den.checked_mul(d).unwrap(),
        );
        !impact.compare(Ratio(1, 10)).is_gt()
    };
    let mut lo = 0;
    let mut hi = sors_math::MAX_QUANTITY;
    while lo < hi {
        let qty = lo + (hi - lo).div_ceil(2);
        if meets_impact(qty) {
            lo = qty;
        } else {
            hi = qty - 1;
        }
    }
    while lo > 0
        && at_start
            .clone()
            .execute(Order::new(1, lo, Side::Buy), 0)
            .is_err()
    {
        lo -= 1;
    }
    lo
}
