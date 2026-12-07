use crate::lmsr::{self, Interval};
use serde_json::{json, Value};
use sors_math::{
    check_solvency, fee, potential, project_prices, quote_trade, reserve_bound,
    validate_trade_mask, MathError, Side, TradeQuote, MAX_ATOMS, MAX_QUANTITY,
};

pub const SHARED_B: u64 = 40_000_000;
pub const FEE_BPS: u16 = 20;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reject {
    Math(MathError),
    AmbiguousLmsrCeiling,
    Slippage,
    InvalidLimit,
}

impl From<MathError> for Reject {
    fn from(value: MathError) -> Self {
        Self::Math(value)
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Order {
    pub mask: u16,
    pub amount: u64,
    pub side: Side,
    pub limit: u64,
}

impl Order {
    pub fn new(mask: u16, amount: u64, side: Side) -> Self {
        Self {
            mask,
            amount,
            side,
            limit: match side {
                Side::Buy => u64::MAX,
                Side::Sell => 1,
            },
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Model {
    SharedQuadratic,
    IndependentQuadratic,
    SharedLmsr,
    IndependentLmsr,
}

impl Model {
    pub const ALL: [Self; 4] = [
        Self::SharedQuadratic,
        Self::IndependentQuadratic,
        Self::SharedLmsr,
        Self::IndependentLmsr,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Self::SharedQuadratic => "shared_quadratic",
            Self::IndependentQuadratic => "independent_quadratic",
            Self::SharedLmsr => "shared_lmsr",
            Self::IndependentLmsr => "independent_lmsr",
        }
    }

    fn independent(self) -> bool {
        matches!(self, Self::IndependentQuadratic | Self::IndependentLmsr)
    }

    fn lmsr(self) -> bool {
        matches!(self, Self::SharedLmsr | Self::IndependentLmsr)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Pool {
    q: [i64; MAX_ATOMS],
    l: [u64; MAX_ATOMS],
    n: usize,
    b: u64,
    reserve: u64,
    vault: u64,
    gross_cash: i128,
    fees: u64,
    lmsr: bool,
}

impl Pool {
    fn new(n: usize, b: u64, reserve: u64, lmsr: bool) -> Self {
        Self {
            q: [0; MAX_ATOMS],
            l: [0; MAX_ATOMS],
            n,
            b,
            reserve,
            vault: reserve,
            gross_cash: 0,
            fees: 0,
            lmsr,
        }
    }

    fn quote(&self, order: Order, fee_bps: u16) -> Result<TradeQuote, Reject> {
        let q = &self.q[..self.n];
        let l = &self.l[..self.n];
        if !self.lmsr {
            return Ok(quote_trade(
                q,
                l,
                self.b,
                fee_bps,
                order.mask,
                order.amount,
                order.side,
            )?);
        }

        validate_trade_mask(order.mask, self.n)?;
        if !(1..=MAX_QUANTITY).contains(&order.amount) {
            return Err(MathError::InvalidAmount.into());
        }
        let mut q_next = self.q;
        let mut l_next = self.l;
        let delta = i64::try_from(order.amount).map_err(|_| MathError::Overflow)?;
        for i in 0..self.n {
            if order.mask & (1 << i) == 0 {
                continue;
            }
            (q_next[i], l_next[i]) = match order.side {
                Side::Buy => (q[i].checked_add(delta), l[i].checked_add(order.amount)),
                Side::Sell => (q[i].checked_sub(delta), l[i].checked_sub(order.amount)),
            }
            .try_into_bounds()?;
        }
        let old = lmsr::cost(q, self.b);
        let new = lmsr::cost(&q_next[..self.n], self.b);
        let gross = lmsr::gross(Interval {
            lo: new.lo.checked_sub(old.hi).ok_or(MathError::Overflow)?,
            hi: new.hi.checked_sub(old.lo).ok_or(MathError::Overflow)?,
        })
        .ok_or(Reject::AmbiguousLmsrCeiling)?;
        if (order.side == Side::Buy && gross <= 0) || (order.side == Side::Sell && gross >= 0) {
            return Err(MathError::ZeroQuote.into());
        }
        let fee = fee(gross, fee_bps)?;
        let magnitude = u64::try_from(gross.unsigned_abs()).map_err(|_| MathError::Overflow)?;
        let cash = match order.side {
            Side::Buy => magnitude.checked_add(fee).ok_or(MathError::Overflow)?,
            Side::Sell => magnitude
                .checked_sub(fee)
                .filter(|&v| v > 0)
                .ok_or(MathError::ZeroPayout)?,
        };
        Ok(TradeQuote {
            side: order.side,
            gross,
            fee,
            cash,
            q_next,
            l_next,
        })
    }

    fn execute(&mut self, order: Order, fee_bps: u16) -> Result<TradeQuote, Reject> {
        if order.limit == 0 {
            return Err(Reject::InvalidLimit);
        }
        check_solvency(self.vault, &self.l[..self.n])?;
        let quote = self.quote(order, fee_bps)?;
        let vault = match order.side {
            Side::Buy if quote.cash <= order.limit => self.vault.checked_add(quote.cash),
            Side::Sell if quote.cash >= order.limit => self.vault.checked_sub(quote.cash),
            _ => return Err(Reject::Slippage),
        }
        .ok_or(MathError::Overflow)?;
        check_solvency(vault, &quote.l_next[..self.n])?;
        let fees = self
            .fees
            .checked_add(quote.fee)
            .ok_or(MathError::Overflow)?;
        let gross_cash = self
            .gross_cash
            .checked_add(quote.gross)
            .ok_or(MathError::Overflow)?;
        self.vault = vault;
        self.fees = fees;
        self.gross_cash = gross_cash;
        self.q = quote.q_next;
        self.l = quote.l_next;
        Ok(quote)
    }

    fn prices(&self) -> (Vec<Interval>, i128) {
        let q = &self.q[..self.n];
        if self.lmsr {
            return (lmsr::prices(q, self.b), lmsr::PRICE_SCALE);
        }
        let p = project_prices(q, self.b).unwrap();
        // For independent binary books this gives all books one common denominator.
        let mult = if self.n == 2 && p.denominator == u128::from(self.b) {
            2
        } else {
            1
        };
        (
            p.numerators[..self.n]
                .iter()
                .map(|&v| {
                    let x = i128::try_from(v).unwrap().checked_mul(mult).unwrap();
                    Interval { lo: x, hi: x }
                })
                .collect(),
            i128::try_from(p.denominator)
                .unwrap()
                .checked_mul(mult)
                .unwrap(),
        )
    }
}

trait CheckedPosition {
    fn try_into_bounds(self) -> Result<(i64, u64), MathError>;
}

impl CheckedPosition for (Option<i64>, Option<u64>) {
    fn try_into_bounds(self) -> Result<(i64, u64), MathError> {
        let q = self
            .0
            .filter(|q| q.unsigned_abs() <= MAX_QUANTITY)
            .ok_or(MathError::InvalidQuantity)?;
        let l = self
            .1
            .filter(|&l| l <= MAX_QUANTITY)
            .ok_or(MathError::LiabilityBound)?;
        Ok((q, l))
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Market {
    pub model: Model,
    n: usize,
    catalog: Vec<u16>,
    pools: Vec<Pool>,
}

impl Market {
    pub fn new(model: Model, n: usize, catalog: &[u16]) -> Self {
        let shared_budget = reserve_bound(SHARED_B, n).unwrap();
        let (pool_n, pool_count) = if model.independent() {
            (2, catalog.len())
        } else {
            (n, 1)
        };
        let budget = shared_budget / u64::try_from(pool_count).unwrap();
        let b = if model.lmsr() {
            lmsr::liquidity(budget, pool_n)
        } else if model.independent() {
            budget.checked_mul(4).unwrap()
        } else {
            SHARED_B
        };
        Self {
            model,
            n,
            catalog: catalog.to_vec(),
            pools: vec![Pool::new(pool_n, b, budget, model.lmsr()); pool_count],
        }
    }

    pub fn execute(&mut self, mut order: Order, fee_bps: u16) -> Result<TradeQuote, Reject> {
        validate_trade_mask(order.mask, self.n)?;
        let i = self
            .catalog
            .iter()
            .position(|&mask| mask == order.mask)
            .ok_or(MathError::InvalidMask)?;
        let index = if self.model.independent() {
            order.mask = 1;
            i
        } else {
            0
        };
        self.pools[index].execute(order, fee_bps)
    }

    pub fn quote_prices(&self) -> (Vec<Interval>, i128) {
        if self.model.independent() {
            let mut denominator = 0;
            let prices = self
                .pools
                .iter()
                .map(|p| {
                    let (prices, d) = p.prices();
                    denominator = d;
                    prices[0]
                })
                .collect();
            return (prices, denominator);
        }
        let (prices, denominator) = self.pools[0].prices();
        let claims = self
            .catalog
            .iter()
            .map(|&mask| {
                let mut sum = Interval { lo: 0, hi: 0 };
                for (i, price) in prices.iter().enumerate() {
                    if mask & (1 << i) != 0 {
                        sum.lo = sum.lo.checked_add(price.lo).unwrap();
                        sum.hi = sum.hi.checked_add(price.hi).unwrap();
                    }
                }
                sum
            })
            .collect();
        (claims, denominator)
    }

    pub fn singleton_buy_prices(&self, amount: u64) -> Option<(Interval, i128)> {
        let mut pool = self.pools[0].clone();
        pool.q[0] = pool.q[0].checked_add(i64::try_from(amount).ok()?)?;
        let (prices, den) = pool.prices();
        Some((prices[0], den))
    }

    pub fn settlement(&self, winner: u8) -> (u64, u64) {
        let (vault, liability) = self.total(|i, pool| {
            let index = if self.model.independent() {
                usize::from(self.catalog[i] & (1 << winner) == 0)
            } else {
                usize::from(winner)
            };
            (pool.vault, pool.l[index])
        });
        (vault.checked_sub(liability).unwrap(), liability)
    }

    pub fn locked(&self) -> (u64, u64) {
        self.total(|_, p| (p.vault, *p.l[..p.n].iter().max().unwrap()))
    }

    fn total(&self, f: impl Fn(usize, &Pool) -> (u64, u64)) -> (u64, u64) {
        self.pools
            .iter()
            .enumerate()
            .map(|(i, p)| f(i, p))
            .fold((0u64, 0u64), |(a, b), (x, y)| {
                (a.checked_add(x).unwrap(), b.checked_add(y).unwrap())
            })
    }

    pub fn loss_bound(&self) -> Value {
        let pool = &self.pools[0];
        let count = i128::try_from(self.pools.len()).unwrap();
        if self.model.lmsr() {
            let v = lmsr::loss_bound(pool.b, pool.n);
            let lo = v.lo.checked_mul(count).unwrap();
            let hi = v.hi.checked_mul(count).unwrap();
            json!({ "lo": ratio(lo, lmsr::SCALE), "hi": ratio(hi, lmsr::SCALE) })
        } else {
            let n = i128::try_from(pool.n).unwrap();
            let num = i128::from(pool.b)
                .checked_mul(n - 1)
                .unwrap()
                .checked_mul(count)
                .unwrap();
            let exact = ratio(num, 2 * n);
            json!({ "lo": exact, "hi": exact })
        }
    }

    pub fn reserve(&self) -> u64 {
        self.total(|_, p| (p.reserve, 0)).0
    }

    pub fn can_cover_loss(&self, loss: i128) -> bool {
        let pool = &self.pools[0];
        let n = i128::try_from(pool.n).unwrap();
        let count = i128::try_from(self.pools.len()).unwrap();
        let (numerator, denominator) = if self.model.lmsr() {
            (lmsr::loss_bound(pool.b, pool.n).hi, lmsr::SCALE)
        } else {
            (i128::from(pool.b).checked_mul(n - 1).unwrap(), 2 * n)
        };
        loss.checked_mul(denominator).unwrap() <= numerator.checked_mul(count).unwrap()
    }

    pub fn config(&self) -> Value {
        json!({
            "pool_count": self.pools.len(),
            "liquidity_b_per_pool": self.pools[0].b,
            "seed_reserve": self.reserve(),
            "continuous_loss_bound": self.loss_bound()
        })
    }

    pub fn fees(&self) -> u64 {
        self.total(|_, p| (p.fees, 0)).0
    }

    pub fn gross_cash(&self) -> i128 {
        self.pools
            .iter()
            .map(|p| p.gross_cash)
            .try_fold(0i128, i128::checked_add)
            .unwrap()
    }

    pub fn rounding(&self) -> Value {
        let p = &self.pools[0];
        let n = i128::try_from(p.n).unwrap();
        // n is 2, 4 or 8; 840 (lcm(1..8)) accommodates all final support sizes.
        let den = if p.lmsr {
            lmsr::SCALE
        } else {
            2 * i128::from(p.b) * 840
        };
        let (lo, hi) = self
            .pools
            .iter()
            .map(|p| {
                if p.lmsr {
                    let new = lmsr::cost(&p.q[..p.n], p.b);
                    let init = lmsr::loss_bound(p.b, p.n);
                    (
                        new.lo.checked_sub(init.hi).unwrap(),
                        new.hi.checked_sub(init.lo).unwrap(),
                    )
                } else {
                    let new = potential(&p.q[..p.n], p.b).unwrap();
                    let exact = new
                        .numerator
                        .checked_mul(840 / i128::from(new.k))
                        .unwrap()
                        .checked_add(i128::from(p.b).pow(2).checked_mul(840 / n).unwrap())
                        .unwrap();
                    (exact, exact)
                }
            })
            .fold((0i128, 0i128), |(lo, hi), (a, b)| {
                (lo.checked_add(a).unwrap(), hi.checked_add(b).unwrap())
            });
        let rounded = self.gross_cash().checked_mul(den).unwrap();
        json!({
            "lo": ratio(rounded.checked_sub(hi).unwrap().max(0), den),
            "hi": ratio(rounded.checked_sub(lo).unwrap(), den),
        })
    }
}

pub fn ratio(num: i128, den: i128) -> Value {
    json!({ "numerator": num.to_string(), "denominator": den.to_string() })
}
