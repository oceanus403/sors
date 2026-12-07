use crate::market::{Order, SHARED_B};
use sors_math::{all_mask, Side, MAX_QUANTITY};

pub struct Flow {
    pub name: &'static str,
    pub orders: Vec<Order>,
}

struct SplitMix64(u64);

impl SplitMix64 {
    fn draw(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    fn pick<T: Copy>(&mut self, values: &[T]) -> T {
        values[(self.draw() % u64::try_from(values.len()).unwrap()) as usize]
    }
}

pub fn catalog(n: usize) -> Vec<u16> {
    let all = all_mask(n).unwrap();
    let alternating = 0x55 & all;
    (1..all)
        .filter(|&mask| {
            let run = mask >> mask.trailing_zeros();
            (run & (run + 1)) == 0 || mask == alternating
        })
        .collect()
}

pub fn flows(seed: u64, n: usize, catalog: &[u16]) -> Vec<Flow> {
    let mut rng = SplitMix64(seed ^ u64::try_from(n).unwrap());
    let sizes = [10_000, 100_000, 1_000_000, 4_000_000];
    let buy = |mask, amount| Order::new(mask, amount, Side::Buy);
    let sell = |mask, amount| Order::new(mask, amount, Side::Sell);
    let all = all_mask(n).unwrap();
    let first = 1 << (rng.draw() % u64::try_from(n).unwrap());
    let mut balanced = Vec::new();
    let mut one_sided = Vec::new();
    let mut threshold_overlap = Vec::new();
    let mut inventory_netting = Vec::new();
    let prefixes: Vec<u16> = (1..n).map(|i| (1 << i) - 1).collect();
    for pair in 0..8 {
        let mask = rng.pick(catalog);
        let size = rng.pick(&sizes);
        balanced.extend([buy(mask, size), sell(mask, size)]);
        one_sided.extend([buy(first, size), buy(first, rng.pick(&sizes))]);
        let require_overlap = pair == 0 && n > 2;
        let prefix = rng.pick(if require_overlap {
            &prefixes[1..]
        } else {
            &prefixes
        });
        let suffix_starts = if require_overlap {
            &prefixes[..prefix.count_ones() as usize - 1]
        } else {
            &prefixes
        };
        let suffix = all ^ rng.pick(suffix_starts);
        threshold_overlap.extend([buy(prefix, size), buy(suffix, size)]);
        let offset = rng.draw() % u64::try_from(n).unwrap();
        let (a, b, union) = if n > 2 {
            let i = (offset % u64::try_from(n - 1).unwrap()) as usize;
            (1 << i, 1 << (i + 1), 3 << i)
        } else {
            (1, 2, 1)
        };
        inventory_netting.extend([buy(a, size), buy(b, size), sell(union, size)]);
    }

    let other = if first == 1 { 2 } else { 1 };
    let jump_claim = catalog
        .iter()
        .copied()
        .filter(|&mask| mask & first == 0 && mask & other != 0)
        .max_by_key(|mask| mask.count_ones())
        .unwrap();
    let jump = vec![
        buy(first, SHARED_B),
        buy(other, 100_000),
        sell(first, 4_000_000),
        buy(other, SHARED_B),
        sell(other, 1_000_000),
        buy(jump_claim, 4_000_000),
    ];
    let boundary = vec![
        buy(first, SHARED_B + 1),
        buy(other, 1),
        sell(first, 1),
        buy(other, 0),
        buy(first, MAX_QUANTITY + 1),
        buy(first, MAX_QUANTITY),
        buy(all, 1),
        sell(other, 4_000_000),
        Order {
            limit: 0,
            ..buy(first, 100_000)
        },
        Order {
            limit: 1,
            ..buy(first, 100_000)
        },
    ];

    [
        ("balanced_round_trip", balanced),
        ("one_sided", one_sided),
        ("threshold_overlap", threshold_overlap),
        ("inventory_netting", inventory_netting),
        ("jump", jump),
        ("boundary", boundary),
    ]
    .into_iter()
    .map(|(name, orders)| Flow { name, orders })
    .collect()
}

pub fn strikes_and_terminal_prices(n: usize) -> (Vec<u64>, Vec<u64>) {
    let ticks = (1..u64::try_from(n).unwrap())
        .map(|i| i * 10_000_000)
        .collect();
    let prices = (0..u64::try_from(n).unwrap())
        .map(|i| i * 10_000_000 + 5_000_000)
        .collect();
    (ticks, prices)
}
