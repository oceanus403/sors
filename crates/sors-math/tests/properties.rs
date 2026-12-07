//! Deterministic randomized and exhaustive property tests for the quadratic market maker
//! (docs/PROTOCOL.md §3, docs/TESTING.md §1). Inputs come from a fixed-seed SplitMix64 stream.

use sors_math::*;

const Q: i64 = MAX_QUANTITY as i64;

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    /// Uniform in `[lo, hi]` (modulo bias is irrelevant for test inputs).
    fn range(&mut self, lo: i128, hi: i128) -> i128 {
        lo + (self.next() as u128 % (hi - lo + 1) as u128) as i128
    }
    /// Spread over decimal magnitudes in `[lo, hi]`, `lo >= 1`.
    fn log(&mut self, lo: u64, hi: u64) -> u64 {
        let digits = |x: u64| x.ilog10() + 1;
        let d = self.range(digits(lo).into(), digits(hi).into()) as u32;
        let a = lo.max(10u64.pow(d - 1));
        let b = hi.min(10u64.saturating_pow(d).saturating_sub(1));
        self.range(a.into(), b.into()) as u64
    }
    fn coin(&mut self) -> bool {
        self.next() & 1 == 1
    }
    fn market(&mut self) -> (usize, u64, Vec<i64>) {
        let n = self.range(2, 8) as usize;
        let b = self.log(MIN_B, MAX_B);
        let scale = self.log(1, MAX_QUANTITY) as i128;
        let q = (0..n).map(|_| self.range(-scale, scale) as i64).collect();
        (n, b, q)
    }
    fn mask(&mut self, n: usize) -> u16 {
        self.range(1, (1 << n) - 2) as u16
    }
    fn side(&mut self) -> Side {
        if self.coin() {
            Side::Buy
        } else {
            Side::Sell
        }
    }
}

/// `C(q) = N / (2 b k)` as `(N, k)`.
fn pot(q: &[i64], b: u64) -> (i128, i128) {
    let c = potential(q, b).unwrap();
    (c.numerator, c.k.into())
}

/// Exact `C(q1) - C(q0)` as `(D, d)` with `d = 2 b k0 k1 > 0`.
fn exact_delta(q0: &[i64], q1: &[i64], b: u64) -> (i128, i128) {
    let (n0, k0) = pot(q0, b);
    let (n1, k1) = pot(q1, b);
    (n1 * k0 - n0 * k1, 2 * b as i128 * k0 * k1)
}

fn apply(q: &[i64], mask: u16, amount: u64, side: Side) -> Vec<i64> {
    let d = match side {
        Side::Buy => amount as i64,
        Side::Sell => -(amount as i64),
    };
    q.iter()
        .enumerate()
        .map(|(i, &x)| if mask >> i & 1 == 1 { x + d } else { x })
        .collect()
}

/// Asserts the internal consistency of a successful quote.
fn check_quote(q: &[i64], l: &[u64], b: u64, fee_bps: u16, mask: u16, amount: u64, t: &TradeQuote) {
    let n = q.len();
    let q_next = apply(q, mask, amount, t.side);
    assert_eq!(t.q_next[..n], q_next[..]);
    for (i, (&li, &next)) in l.iter().zip(&t.l_next[..n]).enumerate() {
        let want = match (mask >> i & 1 == 1, t.side) {
            (false, _) => li,
            (true, Side::Buy) => li + amount,
            (true, Side::Sell) => li - amount,
        };
        assert_eq!(next, want);
    }
    // gross = ceil(exact): exact <= gross < exact + 1, and |gross| <= amount (1-Lipschitz).
    let (dd, d) = exact_delta(q, &q_next, b);
    assert!(t.gross * d >= dd && (t.gross - 1) * d < dd);
    assert!(t.gross.unsigned_abs() <= amount.into());
    let fee_want = (t.gross.unsigned_abs() * u128::from(fee_bps)).div_ceil(10_000);
    assert_eq!(u128::from(t.fee), fee_want);
    match t.side {
        Side::Buy => {
            assert!(t.gross > 0);
            assert_eq!(i128::from(t.cash), t.gross + i128::from(t.fee));
        }
        Side::Sell => {
            assert!(t.gross < 0);
            assert!(t.cash > 0);
            assert_eq!(i128::from(t.cash), -t.gross - i128::from(t.fee));
        }
    }
}

#[test]
fn prices_form_exact_simplex_projection() {
    let mut rng = Rng(1);
    for _ in 0..20_000 {
        let (n, b, q) = rng.market();
        let p = project_prices(&q, b).unwrap();
        let num = &p.numerators[..n];
        assert_eq!(num.iter().sum::<u128>(), p.denominator);
        // Denominator is k*b where k is the number of strictly positive prices.
        let k = num.iter().filter(|&&x| x > 0).count() as u128;
        assert_eq!(p.denominator, k * u128::from(b));
        assert_eq!(potential(&q, b).unwrap().k as u128, k);
        // KKT: k*q_i - num_i is one common threshold T on the support and k*q_j <= T off it.
        let k = k as i128;
        let support: Vec<i128> = (0..n)
            .filter(|&i| num[i] > 0)
            .map(|i| k * q[i] as i128 - num[i] as i128)
            .collect();
        let t = support[0];
        assert!(support.iter().all(|&x| x == t));
        assert!((0..n).all(|i| num[i] > 0 || k * q[i] as i128 <= t));
        // Higher q never has a lower price (monotone order).
        for i in 0..n {
            for j in 0..n {
                if q[i] > q[j] {
                    assert!(num[i] >= num[j]);
                }
            }
        }
        // Derived prices: complement identity and full-set price one.
        let all = all_mask(n).unwrap();
        let m = rng.mask(n);
        assert_eq!(
            p.mask_numerator(m).unwrap() + p.mask_numerator(all ^ m).unwrap(),
            p.denominator
        );
        assert_eq!(p.mask_numerator(all).unwrap(), p.denominator);
    }
}

#[test]
fn potential_translation_invariance() {
    let mut rng = Rng(2);
    let mut checked = 0;
    for _ in 0..20_000 {
        let (_, b, q) = rng.market();
        let (lo, hi) = (q.iter().min().unwrap(), q.iter().max().unwrap());
        let (tmin, tmax) = (-Q - lo, Q - hi);
        let t = rng.range(tmin.into(), tmax.into()) as i64;
        if t == 0 {
            continue;
        }
        let shifted: Vec<i64> = q.iter().map(|x| x + t).collect();
        // Exactly C(q + t*1) = C(q) + t, hence the ceiling is exactly t.
        let (dd, d) = exact_delta(&q, &shifted, b);
        assert_eq!(dd, i128::from(t) * d);
        assert_eq!(cost_delta(&q, &shifted, b), Ok(t.into()));
        assert_eq!(project_prices(&q, b), project_prices(&shifted, b));
        checked += 1;
    }
    assert!(checked > 19_000);
}

#[test]
fn bounded_loss_and_reserve() {
    let mut rng = Rng(3);
    for n in MIN_ATOMS..=MAX_ATOMS {
        for b in [MIN_B, 4_000_000, 999_999_999_999, MAX_B] {
            // C(0) = -b/(2n) exactly.
            let (n0, k0) = pot(&vec![0; n], b);
            assert_eq!(n0 * 2 * n as i128, -(b as i128) * 2 * b as i128 * k0);
            // R = ceil(b(n-1)/(2n)) >= idealized loss bound.
            let r = reserve_bound(b, n).unwrap() as i128;
            let num = b as i128 * (n as i128 - 1);
            assert!(r * 2 * n as i128 >= num && (r - 1) * 2 * (n as i128) < num);
        }
    }
    for _ in 0..20_000 {
        let (n, b, q) = rng.market();
        let (nq, k) = pot(&q, b);
        let b = b as i128;
        for &qi in &q {
            // C(q) >= q_i - b/2  <=>  q_i - [C(q) - C(0)] <= b(n-1)/(2n).
            assert!(2 * b * k * qi as i128 - nq <= b * b * k);
            // Same inequality in the reserve form, with C(0) = -b/(2n), scaled by 2bkn.
            let lhs = 2 * b * k * n as i128 * qi as i128 - n as i128 * nq - b * b * k;
            assert!(lhs <= b * b * k * (n as i128 - 1));
        }
    }
}

#[test]
fn convex_potential_finite_differences() {
    let mut rng = Rng(4);
    for _ in 0..10_000 {
        let (n, b, q) = rng.market();
        let mask = rng.mask(n);
        let amount = rng.log(1, MAX_QUANTITY / 2);
        let q1 = apply(&q, mask, amount, Side::Buy);
        let q2 = apply(&q1, mask, amount, Side::Buy);
        if q2.iter().any(|x| x.unsigned_abs() > MAX_QUANTITY) {
            continue;
        }
        let ((n0, k0), (n1, k1), (n2, k2)) = (pot(&q, b), pot(&q1, b), pot(&q2, b));
        // C(q2) - 2 C(q1) + C(q0) >= 0, scaled by 2b k0 k1 k2.
        assert!(n2 * k0 * k1 - 2 * n1 * k0 * k2 + n0 * k1 * k2 >= 0);
    }
}

#[test]
fn buy_then_sell_never_profits() {
    let mut rng = Rng(5);
    let (mut round_trips, mut rejected_sells) = (0, 0);
    for _ in 0..20_000 {
        let (n, b, q) = rng.market();
        let l: Vec<u64> = (0..n)
            .map(|_| rng.range(0, MAX_QUANTITY.into()) as u64)
            .collect();
        let fee_bps = if rng.coin() {
            0
        } else {
            rng.range(0, 100) as u16
        };
        let mask = rng.mask(n);
        let amount = rng.log(1, MAX_QUANTITY);
        let Ok(buy) = quote_trade(&q, &l, b, fee_bps, mask, amount, Side::Buy) else {
            continue;
        };
        check_quote(&q, &l, b, fee_bps, mask, amount, &buy);
        match quote_trade(
            &buy.q_next[..n],
            &buy.l_next[..n],
            b,
            fee_bps,
            mask,
            amount,
            Side::Sell,
        ) {
            Ok(sell) => {
                check_quote(
                    &buy.q_next[..n],
                    &buy.l_next[..n],
                    b,
                    fee_bps,
                    mask,
                    amount,
                    &sell,
                );
                assert_eq!(sell.q_next[..n], q[..]);
                assert_eq!(sell.l_next[..n], l[..]);
                assert!(-sell.gross <= buy.gross);
                assert!(sell.cash <= buy.cash);
                round_trips += 1;
            }
            Err(MathError::ZeroQuote | MathError::ZeroPayout) => rejected_sells += 1,
            Err(e) => panic!("unexpected {e:?}"),
        }
    }
    assert!(round_trips > 5_000, "{round_trips} / {rejected_sells}");
}

#[test]
fn trade_paths_telescope_and_cycles_never_profit() {
    let mut rng = Rng(6);
    let mut closed = 0;
    for _ in 0..2_000 {
        let (n, b, q0) = rng.market();
        let l0 = vec![MAX_QUANTITY / 2; n];
        let fee_bps = rng.range(0, 100) as u16;
        let (mut q, mut l) = (q0.clone(), l0.clone());
        let (mut gross_sum, mut paid, mut steps) = (0i128, 0i128, 0i128);
        let mut forward = Vec::new();
        let mut step = |q: &mut Vec<i64>, l: &mut Vec<u64>, mask, amount, side| {
            let t = quote_trade(q, l, b, fee_bps, mask, amount, side).ok()?;
            check_quote(q, l, b, fee_bps, mask, amount, &t);
            *q = t.q_next[..n].to_vec();
            *l = t.l_next[..n].to_vec();
            gross_sum += t.gross;
            paid += match side {
                Side::Buy => i128::from(t.cash),
                Side::Sell => -i128::from(t.cash),
            };
            steps += 1;
            Some(())
        };
        let len = rng.range(1, 6);
        let scale = rng.log(1, b);
        for _ in 0..len {
            let (mask, amount, side) = (rng.mask(n), rng.log(1, scale), rng.side());
            if step(&mut q, &mut l, mask, amount, side).is_some() {
                forward.push((mask, amount, side));
            }
        }
        // Unwind in a shuffled order; retry rejected legs once the state has moved.
        for i in (1..forward.len()).rev() {
            forward.swap(i, rng.range(0, i as i128) as usize);
        }
        for _ in 0..3 {
            forward.retain(|&(mask, amount, side)| {
                let rev = if side == Side::Buy {
                    Side::Sell
                } else {
                    Side::Buy
                };
                step(&mut q, &mut l, mask, amount, rev).is_none()
            });
        }
        // Telescoping: C(end) - C(start) <= sum gross < C(end) - C(start) + steps.
        let (dd, d) = exact_delta(&q0, &q, b);
        assert!(gross_sum * d >= dd);
        assert!((gross_sum - steps) * d < dd || (steps == 0 && dd == 0 && gross_sum == 0));
        assert!(paid >= gross_sum);
        if forward.is_empty() && steps > 0 {
            assert_eq!((&q, &l), (&q0, &l0));
            assert!(gross_sum >= 0 && gross_sum < steps);
            assert!(paid >= 0);
            closed += 1;
        }
    }
    assert!(closed > 1_000, "{closed}");
}

#[test]
fn random_operation_traces_stay_solvent() {
    let mut rng = Rng(7);
    let mut accepted = 0;
    for _ in 0..300 {
        let n = rng.range(2, 8) as usize;
        let b = rng.log(MIN_B, MAX_B);
        let fee_bps = if rng.coin() {
            0
        } else {
            rng.range(0, 100) as u16
        };
        let v0 = u128::from(reserve_bound(b, n).unwrap());
        let (mut q, mut l) = (vec![0i64; n], vec![0u64; n]);
        let (mut vault, mut d_net) = (v0, 0i128);
        let scale = rng.log(1, b.saturating_mul(4).min(MAX_QUANTITY));
        for _ in 0..200 {
            let amount = rng.log(1, scale);
            match rng.range(0, 9) {
                0 => {
                    // Complete-set split at par.
                    if l.iter().all(|&x| x + amount <= MAX_QUANTITY) {
                        l.iter_mut().for_each(|x| *x += amount);
                        vault += u128::from(amount);
                        d_net += i128::from(amount);
                    }
                }
                1 => {
                    // Complete-set merge at par.
                    if l.iter().all(|&x| x >= amount) {
                        l.iter_mut().for_each(|x| *x -= amount);
                        vault -= u128::from(amount);
                        d_net -= i128::from(amount);
                    }
                }
                _ => {
                    let (mask, side) = (rng.mask(n), rng.side());
                    if let Ok(t) = quote_trade(&q, &l, b, fee_bps, mask, amount, side) {
                        check_quote(&q, &l, b, fee_bps, mask, amount, &t);
                        q = t.q_next[..n].to_vec();
                        l = t.l_next[..n].to_vec();
                        vault = match side {
                            Side::Buy => vault + u128::from(t.cash),
                            Side::Sell => vault.checked_sub(t.cash.into()).unwrap(),
                        };
                        accepted += 1;
                    }
                }
            }
            for (&li, &qi) in l.iter().zip(&q) {
                assert_eq!(i128::from(li), i128::from(qi) + d_net);
            }
            // V0 + sum(cash) >= l_w for every possible winner w.
            assert!(l.iter().all(|&lw| vault >= u128::from(lw)));
            assert_eq!(check_solvency(u64::try_from(vault).unwrap(), &l), Ok(()));
        }
    }
    assert!(accepted > 20_000, "{accepted}");
}

#[test]
fn exhaustive_small_domain() {
    // n = 2, 3; q on a grid around b; every proper mask; several amounts; both sides; fees 0/100.
    let b = MIN_B;
    let grid: Vec<i64> = (-4..=4).map(|i| i * 500_000).collect();
    let amounts = [1u64, 2, 999, 250_000, 1_000_000, 3_000_000];
    let mut ok = 0;
    for n in 2..=3usize {
        let states = grid.len().pow(n as u32);
        for s in 0..states {
            let q: Vec<i64> = (0..n)
                .map(|i| grid[s / grid.len().pow(i as u32) % grid.len()])
                .collect();
            let l = vec![5_000_000u64; n];
            let p = project_prices(&q, b).unwrap();
            assert_eq!(p.numerators[..n].iter().sum::<u128>(), p.denominator);
            for mask in 1..(1u16 << n) - 1 {
                for &amount in &amounts {
                    for fee_bps in [0u16, 100] {
                        for side in [Side::Buy, Side::Sell] {
                            let got = quote_trade(&q, &l, b, fee_bps, mask, amount, side);
                            let q1 = apply(&q, mask, amount, side);
                            let (dd, d) = exact_delta(&q, &q1, b);
                            match got {
                                Ok(t) => {
                                    check_quote(&q, &l, b, fee_bps, mask, amount, &t);
                                    ok += 1;
                                }
                                Err(MathError::ZeroQuote) => {
                                    // Rejected only when the signed ceiling is zero.
                                    assert!(dd <= 0 && dd > -d);
                                }
                                Err(MathError::ZeroPayout) => {
                                    assert_eq!(side, Side::Sell);
                                    assert!(fee_bps > 0);
                                }
                                Err(e) => panic!("{q:?} {mask} {amount} {e:?}"),
                            }
                        }
                    }
                }
            }
        }
    }
    assert!(ok > 5_000, "{ok}");
}
