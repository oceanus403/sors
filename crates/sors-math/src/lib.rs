//! Exact integer arithmetic for the Sors quadratic cost-function market maker.
//!
//! All functions are pure, allocation-free and use checked integer arithmetic. Inputs outside
//! the protocol bounds are rejected with [`MathError`].

#![no_std]
#![forbid(unsafe_code)]

pub const MIN_ATOMS: usize = 2;
pub const MAX_ATOMS: usize = 8;
pub const MIN_B: u64 = 1_000_000;
pub const MAX_B: u64 = 1_000_000_000_000;
pub const MAX_QUANTITY: u64 = 1_000_000_000_000;
pub const MAX_FEE_BPS: u16 = 100;
pub const BPS_DENOMINATOR: u64 = 10_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MathError {
    Overflow,
    InvalidOutcomeCount,
    InvalidLiquidity,
    InvalidQuantity,
    InvalidAmount,
    InvalidMask,
    InvalidFee,
    InvalidStrikes,
    ZeroQuote,
    ZeroPayout,
    LiabilityBound,
    InsufficientReserve,
}

pub type MathResult<T> = Result<T, MathError>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    Buy,
    Sell,
}

/// Exact marginal prices: `numerators[i] / denominator` for `i < n`; numerators sum to the denominator.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Prices {
    pub n: usize,
    pub numerators: [u128; MAX_ATOMS],
    pub denominator: u128,
}

impl Prices {
    /// Numerator of the derived price of `mask` over the same denominator.
    pub fn mask_numerator(&self, mask: u16) -> MathResult<u128> {
        validate_mask_bits(mask, self.n)?;
        let mut sum = 0u128;
        for i in 0..self.n {
            if mask & (1 << i) != 0 {
                sum = sum
                    .checked_add(self.numerators[i])
                    .ok_or(MathError::Overflow)?;
            }
        }
        Ok(sum)
    }
}

/// Potential `C(q) = numerator / (2 * b * k)`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Potential {
    pub numerator: i128,
    pub k: u8,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TradeQuote {
    pub side: Side,
    /// `ceil(C(q_new) - C(q_old))`: positive for buys, negative for sells.
    pub gross: i128,
    pub fee: u64,
    /// Buy: total collateral paid (`gross + fee`). Sell: net collateral received (`-gross - fee`).
    pub cash: u64,
    pub q_next: [i64; MAX_ATOMS],
    pub l_next: [u64; MAX_ATOMS],
}

fn validate_n(n: usize) -> MathResult<()> {
    if (MIN_ATOMS..=MAX_ATOMS).contains(&n) {
        Ok(())
    } else {
        Err(MathError::InvalidOutcomeCount)
    }
}

fn validate_b(b: u64) -> MathResult<()> {
    if (MIN_B..=MAX_B).contains(&b) {
        Ok(())
    } else {
        Err(MathError::InvalidLiquidity)
    }
}

fn validate_q(q: &[i64]) -> MathResult<()> {
    validate_n(q.len())?;
    if q.iter().all(|x| x.unsigned_abs() <= MAX_QUANTITY) {
        Ok(())
    } else {
        Err(MathError::InvalidQuantity)
    }
}

fn validate_mask_bits(mask: u16, n: usize) -> MathResult<()> {
    validate_n(n)?;
    if mask >> n == 0 {
        Ok(())
    } else {
        Err(MathError::InvalidMask)
    }
}

/// `ALL = (1 << n) - 1`.
pub fn all_mask(n: usize) -> MathResult<u16> {
    validate_n(n)?;
    Ok(((1u32 << n) - 1) as u16)
}

/// Nonempty proper subset of the `n` atoms.
pub fn validate_trade_mask(mask: u16, n: usize) -> MathResult<()> {
    validate_mask_bits(mask, n)?;
    if mask == 0 || mask == all_mask(n)? {
        return Err(MathError::InvalidMask);
    }
    Ok(())
}

/// Wrapper masks: at least two atoms, excluding ALL.
pub fn validate_wrapper_mask(mask: u16, n: usize) -> MathResult<()> {
    validate_trade_mask(mask, n)?;
    if mask.count_ones() < 2 {
        return Err(MathError::InvalidMask);
    }
    Ok(())
}

/// Active indices sorted by `q` descending, index ascending on ties.
fn sorted_order(q: &[i64]) -> [usize; MAX_ATOMS] {
    let mut order = [0usize; MAX_ATOMS];
    for (i, slot) in order.iter_mut().enumerate().take(q.len()) {
        *slot = i;
    }
    let n = q.len();
    for i in 1..n {
        let mut j = i;
        while j > 0 && q[order[j]] > q[order[j - 1]] {
            order.swap(j, j - 1);
            j -= 1;
        }
    }
    order
}

/// Support size `k` and the top-k sums `A = sum q`, `B = sum q^2`.
fn support(q: &[i64], b: u64) -> MathResult<(u8, i128, i128)> {
    validate_q(q)?;
    validate_b(b)?;
    let order = sorted_order(q);
    let b = b as i128;
    let (mut a, mut sq) = (0i128, 0i128);
    let mut best = None;
    for k in 1..=q.len() {
        let x = q[order[k - 1]] as i128;
        a = a.checked_add(x).ok_or(MathError::Overflow)?;
        sq = sq
            .checked_add(x.checked_mul(x).ok_or(MathError::Overflow)?)
            .ok_or(MathError::Overflow)?;
        let lhs = (k as i128).checked_mul(x).ok_or(MathError::Overflow)?;
        let rhs = a.checked_sub(b).ok_or(MathError::Overflow)?;
        if lhs > rhs {
            best = Some((k as u8, a, sq));
        }
    }
    best.ok_or(MathError::Overflow)
}

/// Exact simplex projection of `q / b`.
pub fn project_prices(q: &[i64], b: u64) -> MathResult<Prices> {
    let (k, a, _) = support(q, b)?;
    let b128 = b as i128;
    let k128 = k as i128;
    let mut numerators = [0u128; MAX_ATOMS];
    for (i, &qi) in q.iter().enumerate() {
        let v = k128
            .checked_mul(qi as i128)
            .and_then(|v| v.checked_sub(a))
            .and_then(|v| v.checked_add(b128))
            .ok_or(MathError::Overflow)?;
        numerators[i] = if v > 0 { v as u128 } else { 0 };
    }
    let denominator = (k as u128)
        .checked_mul(b as u128)
        .ok_or(MathError::Overflow)?;
    Ok(Prices {
        n: q.len(),
        numerators,
        denominator,
    })
}

/// Exact potential `C(q) = (k*B - (A-b)^2) / (2*b*k)`.
pub fn potential(q: &[i64], b: u64) -> MathResult<Potential> {
    let (k, a, sq) = support(q, b)?;
    let amb = a.checked_sub(b as i128).ok_or(MathError::Overflow)?;
    let numerator = (k as i128)
        .checked_mul(sq)
        .and_then(|v| v.checked_sub(amb.checked_mul(amb)?))
        .ok_or(MathError::Overflow)?;
    Ok(Potential { numerator, k })
}

/// Mathematical ceiling of `num / den` for `den > 0`.
pub fn signed_ceil_div(num: i128, den: i128) -> MathResult<i128> {
    if den <= 0 {
        return Err(MathError::Overflow);
    }
    let quot = num.checked_div(den).ok_or(MathError::Overflow)?;
    let rem = num.checked_rem(den).ok_or(MathError::Overflow)?;
    if rem > 0 {
        quot.checked_add(1).ok_or(MathError::Overflow)
    } else {
        Ok(quot)
    }
}

/// `ceil(C(q_new) - C(q_old))`.
pub fn cost_delta(q_old: &[i64], q_new: &[i64], b: u64) -> MathResult<i128> {
    if q_old.len() != q_new.len() {
        return Err(MathError::InvalidOutcomeCount);
    }
    let old = potential(q_old, b)?;
    let new = potential(q_new, b)?;
    let d = new
        .numerator
        .checked_mul(old.k as i128)
        .and_then(|x| x.checked_sub(old.numerator.checked_mul(new.k as i128)?))
        .ok_or(MathError::Overflow)?;
    let den = 2i128
        .checked_mul(b as i128)
        .and_then(|x| x.checked_mul(old.k as i128))
        .and_then(|x| x.checked_mul(new.k as i128))
        .ok_or(MathError::Overflow)?;
    signed_ceil_div(d, den)
}

/// `ceil(|gross| * fee_bps / 10000)`.
pub fn fee(gross: i128, fee_bps: u16) -> MathResult<u64> {
    if fee_bps > MAX_FEE_BPS {
        return Err(MathError::InvalidFee);
    }
    let num = gross
        .unsigned_abs()
        .checked_mul(fee_bps as u128)
        .ok_or(MathError::Overflow)?;
    let den = BPS_DENOMINATOR as u128;
    let f = num / den + u128::from(num % den != 0);
    u64::try_from(f).map_err(|_| MathError::Overflow)
}

/// Exact quote and next state for buying or selling `amount` of every atom in `mask`.
pub fn quote_trade(
    q: &[i64],
    l: &[u64],
    b: u64,
    fee_bps: u16,
    mask: u16,
    amount: u64,
    side: Side,
) -> MathResult<TradeQuote> {
    let n = q.len();
    validate_q(q)?;
    if l.len() != n {
        return Err(MathError::InvalidOutcomeCount);
    }
    if l.iter().any(|&li| li > MAX_QUANTITY) {
        return Err(MathError::LiabilityBound);
    }
    validate_trade_mask(mask, n)?;
    if amount == 0 || amount > MAX_QUANTITY {
        return Err(MathError::InvalidAmount);
    }
    let mut q_next = [0i64; MAX_ATOMS];
    let mut l_next = [0u64; MAX_ATOMS];
    q_next[..n].copy_from_slice(q);
    l_next[..n].copy_from_slice(l);
    let delta = amount as i64;
    for i in 0..n {
        if mask & (1 << i) == 0 {
            continue;
        }
        let (qi, li) = match side {
            Side::Buy => (q[i].checked_add(delta), l[i].checked_add(amount)),
            Side::Sell => (q[i].checked_sub(delta), l[i].checked_sub(amount)),
        };
        let qi = qi.ok_or(MathError::InvalidQuantity)?;
        let li = li.ok_or(MathError::LiabilityBound)?;
        if qi.unsigned_abs() > MAX_QUANTITY {
            return Err(MathError::InvalidQuantity);
        }
        if li > MAX_QUANTITY {
            return Err(MathError::LiabilityBound);
        }
        q_next[i] = qi;
        l_next[i] = li;
    }
    let gross = cost_delta(q, &q_next[..n], b)?;
    if gross == 0 {
        return Err(MathError::ZeroQuote);
    }
    let f = fee(gross, fee_bps)?;
    let cash = match side {
        Side::Buy => {
            if gross < 0 {
                return Err(MathError::ZeroQuote);
            }
            u64::try_from(gross)
                .ok()
                .and_then(|g| g.checked_add(f))
                .ok_or(MathError::Overflow)?
        }
        Side::Sell => {
            if gross > 0 {
                return Err(MathError::ZeroQuote);
            }
            let net = gross
                .checked_neg()
                .and_then(|g| g.checked_sub(f as i128))
                .ok_or(MathError::Overflow)?;
            if net <= 0 {
                return Err(MathError::ZeroPayout);
            }
            u64::try_from(net).map_err(|_| MathError::Overflow)?
        }
    };
    Ok(TradeQuote {
        side,
        gross,
        fee: f,
        cash,
        q_next,
        l_next,
    })
}

/// Minimum initial reserve `R = ceil(b*(n-1)/(2n))`.
pub fn reserve_bound(b: u64, n: usize) -> MathResult<u64> {
    validate_b(b)?;
    validate_n(n)?;
    let num = (b as u128) * (n as u128 - 1);
    let den = 2 * n as u128;
    let r = num / den + u128::from(num % den != 0);
    u64::try_from(r).map_err(|_| MathError::Overflow)
}

/// `L = max(l)`.
pub fn maximum_liability(l: &[u64]) -> MathResult<u64> {
    validate_n(l.len())?;
    Ok(l.iter().copied().max().unwrap_or(0))
}

/// Validates strictly increasing positive strikes for `n = strikes.len() + 1` atoms.
pub fn validate_strikes(strikes: &[u64]) -> MathResult<()> {
    validate_n(strikes.len() + 1)?;
    if strikes.first() == Some(&0) || strikes.windows(2).any(|w| w[0] >= w[1]) {
        return Err(MathError::InvalidStrikes);
    }
    Ok(())
}

/// Winning atom: the number of strikes strictly below `price`.
pub fn winner_index(strikes: &[u64], price: u64) -> MathResult<u8> {
    validate_strikes(strikes)?;
    Ok(strikes.iter().filter(|&&k| k < price).count() as u8)
}

/// Residual LP payout `floor((V - W) * s / T)` for burning `s` of `T` shares.
pub fn quote_lp_exit(
    vault: u64,
    winning_supply: u64,
    lp_supply: u64,
    shares: u64,
) -> MathResult<u64> {
    if shares == 0 || shares > lp_supply {
        return Err(MathError::InvalidAmount);
    }
    let equity = vault
        .checked_sub(winning_supply)
        .ok_or(MathError::InsufficientReserve)?;
    let payout = (equity as u128)
        .checked_mul(shares as u128)
        .ok_or(MathError::Overflow)?
        / lp_supply as u128;
    u64::try_from(payout).map_err(|_| MathError::Overflow)
}

/// Pre-resolution solvency: `V >= max(l)`.
pub fn check_solvency(vault: u64, l: &[u64]) -> MathResult<()> {
    if vault >= maximum_liability(l)? {
        Ok(())
    } else {
        Err(MathError::InsufficientReserve)
    }
}

#[cfg(test)]
mod tests;
