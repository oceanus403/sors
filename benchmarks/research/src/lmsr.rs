use sors_math::signed_ceil_div;

pub const SCALE: i128 = 1_000_000_000_000_000_000;
pub const PRICE_SCALE: i128 = 1_000_000_000;

#[derive(Clone, Copy, Debug)]
pub struct Interval {
    pub lo: i128,
    pub hi: i128,
}

impl Interval {
    fn exact(x: i128) -> Self {
        Self { lo: x, hi: x }
    }

    fn add(self, rhs: Self) -> Self {
        Self {
            lo: self.lo.checked_add(rhs.lo).unwrap(),
            hi: self.hi.checked_add(rhs.hi).unwrap(),
        }
    }

    fn div(self, d: i128) -> Self {
        Self {
            lo: self.lo / d,
            hi: ceil(self.hi, d),
        }
    }

    fn mul(self, rhs: Self) -> Self {
        Self {
            lo: self.lo.checked_mul(rhs.lo).unwrap() / SCALE,
            hi: ceil(self.hi.checked_mul(rhs.hi).unwrap(), SCALE),
        }
    }

    fn ratio(self, rhs: Self) -> Self {
        Self {
            lo: self.lo.checked_mul(SCALE).unwrap() / rhs.hi,
            hi: ceil(self.hi.checked_mul(SCALE).unwrap(), rhs.lo),
        }
    }
}

fn ceil(num: i128, den: i128) -> i128 {
    signed_ceil_div(num, den).unwrap()
}

fn exp_neg(num: i128, mut den: i128) -> Interval {
    if num == 0 {
        return Interval::exact(SCALE);
    }
    let mut squares = 0;
    while num > den.checked_div(2).unwrap() {
        den = den.checked_mul(2).unwrap();
        squares += 1;
    }
    let scaled_num = num.checked_mul(SCALE).unwrap();
    let x = Interval {
        lo: scaled_num / den,
        hi: ceil(scaled_num, den),
    };
    let mut term = Interval::exact(SCALE);
    let mut sum = term;
    for i in 1..=20 {
        term = term.mul(x).div(i);
        sum = sum.add(term);
    }
    // At x <= 1/2 the remaining positive Taylor terms sum to less than 1/SCALE.
    sum.hi = sum.hi.checked_add(1).unwrap();
    let mut inverse = Interval::exact(SCALE).ratio(sum);
    for _ in 0..squares {
        inverse = inverse.mul(inverse);
    }
    inverse
}

fn log(x: Interval) -> Interval {
    let one = Interval::exact(SCALE);
    let t = Interval {
        lo: x.lo.checked_sub(SCALE).unwrap(),
        hi: x.hi.checked_sub(SCALE).unwrap(),
    }
    .ratio(x.add(one));
    let square = t.mul(t);
    let mut term = t;
    let mut sum = Interval::exact(0);
    for i in 0..96 {
        sum = sum.add(term.div(2 * i + 1));
        term = term.mul(square);
    }
    // x <= 8, so t <= 7/9 and the log series tail is less than 1/SCALE.
    let mut result = sum.mul(Interval::exact(2 * SCALE));
    result.hi = result.hi.checked_add(1).unwrap();
    result
}

pub fn liquidity(budget: u64, n: usize) -> u64 {
    let logarithm = log(Interval::exact(i128::try_from(n).unwrap() * SCALE));
    u64::try_from(i128::from(budget).checked_mul(SCALE).unwrap() / logarithm.hi).unwrap()
}

pub fn loss_bound(b: u64, n: usize) -> Interval {
    let ln = log(Interval::exact(i128::try_from(n).unwrap() * SCALE));
    Interval {
        lo: ln.lo.checked_mul(i128::from(b)).unwrap(),
        hi: ln.hi.checked_mul(i128::from(b)).unwrap(),
    }
}

fn weights(q: &[i64], b: u64) -> (i64, Vec<Interval>, Interval) {
    let max = *q.iter().max().unwrap();
    let weights: Vec<_> = q
        .iter()
        .map(|&qi| exp_neg(i128::from(max) - i128::from(qi), i128::from(b)))
        .collect();
    let sum = weights
        .iter()
        .copied()
        .fold(Interval::exact(0), Interval::add);
    (max, weights, sum)
}

pub fn cost(q: &[i64], b: u64) -> Interval {
    let (max, _, sum) = weights(q, b);
    let logarithm = log(sum);
    let max = i128::from(max).checked_mul(SCALE).unwrap();
    let to_cost = |x: i128| {
        x.checked_mul(i128::from(b))
            .unwrap()
            .checked_add(max)
            .unwrap()
    };
    Interval {
        lo: to_cost(logarithm.lo),
        hi: to_cost(logarithm.hi),
    }
}

pub fn prices(q: &[i64], b: u64) -> Vec<Interval> {
    let (_, weights, sum) = weights(q, b);
    weights
        .into_iter()
        .map(|weight| weight.ratio(sum).div(SCALE / PRICE_SCALE))
        .collect()
}

pub fn gross(delta: Interval) -> Option<i128> {
    let rounded_lo = ceil(delta.lo, SCALE);
    let rounded_hi = ceil(delta.hi, SCALE);
    // Do not use an ambiguous integer quote, even if it would favor the vault.
    (rounded_lo == rounded_hi).then_some(rounded_hi)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reference_intervals_contain_known_values() {
        let ln_two = loss_bound(1, 2);
        assert!(ln_two.lo <= 693_147_180_559_945_309);
        assert!(ln_two.hi >= 693_147_180_559_945_310);
        assert!(ln_two.hi - ln_two.lo < 500);
        let exp_minus_one = exp_neg(1, 1);
        assert!(exp_minus_one.lo <= 367_879_441_171_442_321);
        assert!(exp_minus_one.hi >= 367_879_441_171_442_322);
        assert!(exp_minus_one.hi - exp_minus_one.lo < 50);
        let a = prices(&[1_000_000, 0], 1_000_000);
        assert_eq!((a[0].lo, a[0].hi), (731_058_578, 731_058_579));
        assert_eq!((a[1].lo, a[1].hi), (268_941_421, 268_941_422));
    }
}
