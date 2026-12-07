use litesvm::LiteSVM;
use solana_signer::Signer;
use sors::{errors::SorsError, instruction, GroupStatus};
use sors_math::{quote_trade, reserve_bound, Side};
use sors_tests::*;

use crate::market::*;

struct Xorshift(u64);

impl Xorshift {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
}

fn open_market(svm: &mut LiteSVM, user: &Keypair, id: u64) -> (Market, Ledger) {
    let market = Market::new(user.pubkey(), id, 8);
    let mut model = Ledger::new(2 * CASH);
    ok(svm, user, market.initialize(id));
    model.check(svm, &market);
    init_atoms(svm, user, &market, &model);
    let reserve = reserve_bound(B, market.n).unwrap();
    ok(
        svm,
        user,
        lp_deposit_ix(market.user, market.addresses, reserve),
    );
    model.cash -= reserve;
    model.vault += reserve;
    model.lp += reserve;
    model.check(svm, &market);
    ok(svm, user, open_group_ix(market.user, market.addresses));
    model.status = GroupStatus::Open;
    model.check(svm, &market);
    setup_wrapper(svm, user, &market, &mut model);
    ok(svm, user, model.set(&market, 1_000_000, true));
    model.check(svm, &market);
    (market, model)
}

#[test]
fn mixed_transactions_preserve_invariants() {
    const OPERATIONS: usize = 2_048;
    let (mut svm, alice) = environment();
    let bob = funded_signer(&mut svm);
    user_with_collateral(&mut svm, &bob);
    let (a, a_model) = open_market(&mut svm, &alice, 1);
    let (b, b_model) = open_market(&mut svm, &bob, 2);
    let markets = [&a, &b];
    let financial_keys = markets.map(|market| market.keys().collect::<Vec<_>>());
    let users = [&alice, &bob];
    let mut models = [a_model, b_model];
    let mut rng = Xorshift(0x50_52_53_24_08_a1_b2_c3);
    let mut counts = [[0; 12]; 2];
    for index in 0..OPERATIONS {
        let branch = index % markets.len();
        // I13: The other market must not change, even on a successful transaction.
        let idle = &financial_keys[1 - branch];
        let snapshot = |svm: &LiteSVM| {
            idle.iter()
                .map(|key| svm.get_account(key))
                .collect::<Vec<_>>()
        };
        let before = snapshot(&svm);
        let (market, user, model, counts) = (
            markets[branch],
            users[branch],
            &mut models[branch],
            &mut counts[branch],
        );
        let operation = (rng.next() % counts.len() as u64) as usize;
        let amount = 1_000 + rng.next() % 5_000;
        let mask = 1 + (rng.next() as u16 % (market.all() - 1));
        let i = (rng.next() % market.n as u64) as usize;
        let available = |mask| market.indices(mask).map(|i| model.claims[i]).min().unwrap();
        let minimal = market.trade(market.all(), instruction::Split { amount: 0 });
        let ix = match operation {
            0 => Some(model.set(market, amount, true)),
            1 => Some(model.set(market, amount.min(available(market.all())), false)),
            2 => Some(model.trade(market, mask, amount, Side::Buy)),
            3 => {
                let amount = amount.min(available(mask));
                Some(model.trade(market, mask, amount, Side::Sell))
            }
            4 => Some(model.convert(market, amount.min(available(MASK)), true)),
            5 if model.wrapped > 0 => Some(model.convert(market, amount.min(model.wrapped), false)),
            5 => {
                reject(
                    &mut svm,
                    user,
                    &markets,
                    &[market.convert(MASK, 1, false)],
                    0,
                    SorsError::InsufficientBalance,
                );
                None
            }
            6 => {
                model.claims[i] -= 1;
                Some(market.burn(market.claim(i), market.mint(i), 1))
            }
            7 => {
                model.cash -= amount;
                model.vault += amount;
                Some(market.transfer(market.cash(), market.addresses.vault, amount))
            }
            8 => {
                model.claims[0] -= 1;
                model.escrow[0] += 1;
                Some(market.transfer(market.claim(0), market.escrow(MASK, 0), 1))
            }
            9 => {
                let donate = market.transfer(market.cash(), market.addresses.vault, amount);
                reject(
                    &mut svm,
                    user,
                    &markets,
                    &[donate, minimal],
                    1,
                    SorsError::InvalidAmount,
                );
                None
            }
            10 => {
                let quote = quote_trade(
                    &model.q[..market.n],
                    &model.l[..market.n],
                    B,
                    FEE_BPS,
                    mask,
                    amount,
                    Side::Buy,
                )
                .unwrap();
                let ix = market.trade(
                    mask,
                    instruction::Buy {
                        mask,
                        amount,
                        max_payment: quote.cash - 1,
                    },
                );
                reject(
                    &mut svm,
                    user,
                    &markets,
                    &[ix],
                    0,
                    SorsError::SlippageExceeded,
                );
                None
            }
            11 => {
                let ix = market.convert(MASK, model.wrapped + 1, false);
                reject(
                    &mut svm,
                    user,
                    &markets,
                    &[ix],
                    0,
                    SorsError::InsufficientBalance,
                );
                None
            }
            _ => unreachable!(),
        };
        if let Some(ix) = ix {
            ok(&mut svm, user, ix);
            counts[operation] += 1;
        } else if operation >= 9 {
            counts[operation] += 1;
        }
        assert_eq!(snapshot(&svm), before);
        for (model, market) in models.iter().zip(markets) {
            model.check(&svm, market);
        }
    }
    assert!(
        counts.into_iter().flatten().all(|count| count > 0),
        "{counts:?}"
    );
}
