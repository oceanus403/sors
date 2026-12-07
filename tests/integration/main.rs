//! Cross-module integration tests.

mod adversarial;
mod exhaustive;
mod market;
mod randomized;

use litesvm::LiteSVM;
use market::*;
use solana_signer::Signer;
use solana_transaction::Instruction;
use sors::{errors::SorsError, GroupStatus};
use sors_math::{reserve_bound, winner_index, Side};
use sors_tests::*;

fn step(
    svm: &mut LiteSVM,
    user: &Keypair,
    market: &Market,
    model: &mut Ledger,
    apply: impl FnOnce(&mut Ledger) -> Instruction,
) {
    let ix = apply(model);
    ok(svm, user, ix);
    model.check(svm, market);
}

fn lifecycle(n: usize) {
    let (mut svm, user) = environment();
    let market = Market::new(user.pubkey(), 1, n);
    let mut model = Ledger::new(CASH);
    let reserve = reserve_bound(B, n).unwrap();
    ok(&mut svm, &user, market.initialize(1));
    model.check(&svm, &market);
    init_atoms(&mut svm, &user, &market, &model);

    for (deposit, amount) in [(true, reserve + 10), (false, 10)] {
        let ix = if deposit {
            model.cash -= amount;
            model.vault += amount;
            model.lp += amount;
            lp_deposit_ix(market.user, market.addresses, amount)
        } else {
            model.cash += amount;
            model.vault -= amount;
            model.lp -= amount;
            lp_withdraw_funding_ix(market.user, market.addresses, amount, amount)
        };
        ok(&mut svm, &user, ix);
        model.check(&svm, &market);
    }
    ok(
        &mut svm,
        &user,
        open_group_ix(market.user, market.addresses),
    );
    model.status = GroupStatus::Open;
    model.check(&svm, &market);

    let trades = if n == 2 { 1 } else { MASK };
    step(&mut svm, &user, &market, &mut model, |m| {
        m.set(&market, 500_000, true)
    });
    step(&mut svm, &user, &market, &mut model, |m| {
        m.trade(&market, trades, 100_000, Side::Buy)
    });
    step(&mut svm, &user, &market, &mut model, |m| {
        m.trade(&market, trades, 52_000, Side::Sell)
    });
    step(&mut svm, &user, &market, &mut model, |m| {
        m.set(&market, 80_000, false)
    });

    if n == 2 {
        // No mask in a two-atom group is both a union and a proper subset.
        for mask in [1, market.all()] {
            reject(
                &mut svm,
                &user,
                &[&market],
                &[market.initialize_wrapper(mask)],
                0,
                BAD_WRAPPER_MASK,
            );
            model.check(&svm, &market);
        }
    } else {
        setup_wrapper(&mut svm, &user, &market, &mut model);
        step(&mut svm, &user, &market, &mut model, |m| {
            m.convert(&market, 150_000, true)
        });
        step(&mut svm, &user, &market, &mut model, |m| {
            m.convert(&market, 50_000, false)
        });
        reject_escrow_transfer(&mut svm, &user, &market);
        let excess = 17;
        step(&mut svm, &user, &market, &mut model, |m| {
            m.claims[1] -= excess;
            m.escrow[1] += excess;
            market.transfer(market.claim(1), market.escrow(MASK, 1), excess)
        });
        reject(
            &mut svm,
            &user,
            &[&market],
            &[market.convert(MASK, model.wrapped + 1, false)],
            0,
            SorsError::InsufficientBalance,
        );
    }

    step(&mut svm, &user, &market, &mut model, |m| {
        m.claims[0] -= 7;
        market.burn(market.claim(0), market.mint(0), 7)
    });
    step(&mut svm, &user, &market, &mut model, |m| {
        m.cash -= 313;
        m.vault += 313;
        market.transfer(market.cash(), market.addresses.vault, 313)
    });

    reject(
        &mut svm,
        &user,
        &[&market],
        &[market.exit(None, 1, 0)],
        0,
        SorsError::InvalidStatus,
    );
    warp_timestamp(&mut svm, market.proof.expiry);
    let outsider = funded_signer(&mut svm);
    ok(&mut svm, &outsider, market.freeze(outsider.pubkey()));
    model.status = GroupStatus::Frozen;
    model.check(&svm, &market);
    reject(
        &mut svm,
        &user,
        &[&market],
        &[market.exit(None, 1, 0)],
        0,
        SorsError::InvalidStatus,
    );

    let winner = usize::from(winner_index(&market.strikes(), market.proof.price).unwrap());
    assert_eq!(
        winner, 0,
        "price exactly at the first strike stays below it"
    );
    ok(
        &mut svm,
        &outsider,
        market.resolve(outsider.pubkey(), winner),
    );
    model.status = GroupStatus::Resolved;
    model.winner = Some(winner);
    model.check(&svm, &market);
    reject(
        &mut svm,
        &outsider,
        &[&market],
        &[market.resolve(outsider.pubkey(), winner)],
        0,
        SorsError::AlreadyResolved,
    );
    reject(
        &mut svm,
        &user,
        &[&market],
        &[market.redeem(1, 1)],
        0,
        SorsError::NotWinningOutcome,
    );

    // First exit prices shares against outstanding winning supply, including
    // the portion in escrow. The final exit happens after all redeemable
    // claims have been paid and must not touch any donated escrow backing.
    let first_shares = model.lp / 3;
    step(&mut svm, &user, &market, &mut model, |m| {
        m.exit(&market, first_shares)
    });
    if n != 2 {
        let wrapped = model.wrapped;
        step(&mut svm, &user, &market, &mut model, |m| {
            m.convert(&market, wrapped, false)
        });
        reject(
            &mut svm,
            &user,
            &[&market],
            &[market.convert(MASK, 1, false)],
            0,
            SorsError::InsufficientBalance,
        );
        reject_escrow_transfer(&mut svm, &user, &market);
    }
    let winning_claims = model.claims[winner];
    step(&mut svm, &user, &market, &mut model, |m| {
        m.redeem(&market, winning_claims)
    });
    let remaining_shares = model.lp;
    step(&mut svm, &user, &market, &mut model, |m| {
        m.exit(&market, remaining_shares)
    });
    assert_eq!(model.vault, 0);
    assert_eq!(model.escrow[1], if n == 2 { 0 } else { 17 });
}

#[test]
fn two_atom_lifecycle() {
    lifecycle(2);
}

#[test]
fn eight_atom_lifecycle() {
    lifecycle(8);
}

#[test]
fn canceled_group_refunds_live_equity() {
    let (mut svm, user) = environment();
    let market = Market::new(user.pubkey(), 1, 2);
    let mut model = Ledger::new(CASH);
    ok(&mut svm, &user, market.initialize(1));
    model.check(&svm, &market);
    create_ata(&mut svm, &user, market.user, market.addresses.lp_mint);
    model.check(&svm, &market);
    step(&mut svm, &user, &market, &mut model, |m| {
        m.lp += 1_000;
        m.cash -= 1_000;
        m.vault += 1_000;
        lp_deposit_ix(market.user, market.addresses, 1_000)
    });
    step(&mut svm, &user, &market, &mut model, |m| {
        m.cash -= 107;
        m.vault += 107;
        market.transfer(market.cash(), market.addresses.vault, 107)
    });
    ok(
        &mut svm,
        &user,
        cancel_group_ix(market.user, market.addresses.group),
    );
    model.status = GroupStatus::Canceled;
    model.check(&svm, &market);
    step(&mut svm, &user, &market, &mut model, |m| {
        m.exit(&market, 1_000)
    });
    assert_eq!(model.cash, CASH);
}
