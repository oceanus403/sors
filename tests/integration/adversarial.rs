use anchor_lang::{error::ErrorCode, prelude::Pubkey};
use anchor_spl::token_2022;
use litesvm::LiteSVM;
use solana_signer::Signer;
use solana_transaction::Instruction;
use sors::{errors::SorsError, instruction, GroupStatus};
use sors_math::reserve_bound;
use sors_tests::*;

use crate::market::*;

fn funded(svm: &mut LiteSVM, user: &Keypair, id: u64) -> Market {
    let market = Market::new(user.pubkey(), id, 8);
    ok(svm, user, market.initialize(id));
    for i in 0..market.n {
        ok(
            svm,
            user,
            initialize_atom_ix(market.user, market.addresses, i as u8),
        );
        create_ata(svm, user, market.user, market.mint(i));
    }
    create_ata(svm, user, market.user, market.addresses.lp_mint);
    ok(
        svm,
        user,
        lp_deposit_ix(
            market.user,
            market.addresses,
            reserve_bound(B, market.n).unwrap(),
        ),
    );
    market
}

fn split(market: &Market, amount: u64) -> Instruction {
    market.trade(market.all(), instruction::Split { amount })
}

fn market_trades(market: &Market) -> [Instruction; 4] {
    let amount = 1_000;
    let mask = MASK;
    [
        split(market, amount),
        market.trade(market.all(), instruction::Merge { amount }),
        market.trade(
            mask,
            instruction::Buy {
                mask,
                amount,
                max_payment: u64::MAX,
            },
        ),
        market.trade(
            mask,
            instruction::Sell {
                mask,
                amount,
                min_receipt: 1,
            },
        ),
    ]
}

fn replace(mut ix: Instruction, slot: usize, key: Pubkey) -> Instruction {
    ix.accounts[slot].pubkey = key;
    ix
}

fn escrow_stage(svm: &mut LiteSVM, user: &Keypair, market: &Market, mask: u16) {
    ok(svm, user, market.initialize_wrapper(mask));
    for i in market.indices(mask) {
        ok(svm, user, market.initialize_escrow(mask, i));
    }
}

#[test]
fn cross_group_accounts_are_rejected_across_modules() {
    let (mut svm, user) = environment();
    let a = funded(&mut svm, &user, 1);
    let b = funded(&mut svm, &user, 2);
    let substitute = |svm: &mut LiteSVM, ix: &Instruction, slot, key, code: u32| {
        reject(
            svm,
            &user,
            &[&a, &b],
            &[replace(ix.clone(), slot, key)],
            0,
            code,
        );
    };
    let seeds = ErrorCode::ConstraintSeeds as u32;
    let associated = ErrorCode::ConstraintTokenOwner as u32;
    let invalid_account = SorsError::InvalidAccount.into();
    let invalid_authority = SorsError::InvalidAuthority.into();
    let invalid_mint = SorsError::InvalidMint.into();
    let duplicate = SorsError::DuplicateAccount.into();
    let token_2022 = token_2022::ID;
    let foreign_lp = ata(b.user, b.addresses.lp_mint);

    let create = Market::new(user.pubkey(), 3, 8);
    substitute(&mut svm, &create.initialize(3), 3, b.addresses.group, seeds);
    let atom = initialize_atom_ix(a.user, a.addresses, 0);
    substitute(&mut svm, &atom, 2, b.mint(0), seeds);
    let faucet = faucet_ix(a.user, 1);
    substitute(&mut svm, &faucet, 3, foreign_lp, invalid_mint);
    substitute(
        &mut svm,
        &faucet,
        4,
        token_2022,
        SorsError::InvalidTokenProgram.into(),
    );
    for ix in [
        lp_deposit_ix(a.user, a.addresses, 1),
        lp_withdraw_funding_ix(a.user, a.addresses, 1, 1),
    ] {
        for (slot, key, code) in [
            (3, b.addresses.vault, invalid_authority),
            (4, b.addresses.lp_mint, invalid_mint),
            (6, foreign_lp, invalid_mint),
            (7, token_2022, SorsError::InvalidTokenProgram.into()),
        ] {
            substitute(&mut svm, &ix, slot, key, code);
        }
    }
    let open = open_group_ix(a.user, a.addresses);
    substitute(&mut svm, &open, 3, b.addresses.vault, invalid_authority);
    substitute(&mut svm, &open, 4, b.addresses.lp_mint, invalid_mint);
    for market in [&a, &b] {
        ok(
            &mut svm,
            &user,
            open_group_ix(market.user, market.addresses),
        );
        ok(&mut svm, &user, split(market, 100_000));
    }

    for ix in market_trades(&a) {
        for (slot, key, code) in [
            (3, b.addresses.vault, associated),
            (5, token_2022, WRONG_PROGRAM),
            (6, b.mint(0), invalid_mint),
            (7, b.claim(0), invalid_account),
            (7, a.addresses.vault, duplicate),
            (8, a.mint(0), duplicate),
        ] {
            substitute(&mut svm, &ix, slot, key, code);
        }
    }

    escrow_stage(&mut svm, &user, &b, MASK);
    let init = a.initialize_wrapper(MASK);
    substitute(&mut svm, &init, 2, b.wrapper(MASK), seeds);
    substitute(&mut svm, &init, 4, token_2022, WRONG_PROGRAM);
    ok(&mut svm, &user, init);
    let init = a.initialize_escrow(MASK, 0);
    let foreign_wrapper_escrow = create_ata(&mut svm, &user, b.wrapper(MASK), a.mint(0));
    let foreign_mint_escrow = create_ata(&mut svm, &user, a.wrapper(MASK), b.mint(0));
    for (slot, key, escrow) in [
        (2, b.wrapper(MASK), foreign_wrapper_escrow),
        (3, b.mint(0), foreign_mint_escrow),
    ] {
        let foreign = replace(replace(init.clone(), slot, key), 4, escrow);
        reject(&mut svm, &user, &[&a, &b], &[foreign], 0, seeds);
    }
    substitute(
        &mut svm,
        &init,
        4,
        b.escrow(MASK, 0),
        ErrorCode::ConstraintTokenMint as u32,
    );
    substitute(&mut svm, &init, 5, token_2022, WRONG_PROGRAM);
    for i in a.indices(MASK) {
        ok(&mut svm, &user, a.initialize_escrow(MASK, i));
    }
    let activate = a.activate(MASK);
    substitute(&mut svm, &activate, 2, b.wrapper(MASK), seeds);
    substitute(&mut svm, &activate, 4, b.escrow(MASK, 0), invalid_account);
    substitute(&mut svm, &activate, 4, a.wrapper(MASK), duplicate);
    substitute(&mut svm, &activate, 6, a.escrow(MASK, 0), duplicate);
    for market in [&a, &b] {
        ok(&mut svm, &user, market.activate(MASK));
        create_ata(&mut svm, &user, market.user, market.wrapper_mint(MASK));
        ok(&mut svm, &user, market.convert(MASK, 10_000, true));
    }
    for wrap in [true, false] {
        let ix = a.convert(MASK, 1, wrap);
        for (slot, key, code) in [
            (2, b.wrapper(MASK), seeds),
            (3, b.wrapper_mint(MASK), seeds),
            (5, token_2022, WRONG_PROGRAM),
            (6, b.mint(0), invalid_mint),
            (7, b.claim(0), invalid_account),
            (8, b.escrow(MASK, 0), invalid_account),
            (8, a.claim(0), duplicate),
            (11, a.escrow(MASK, 0), duplicate),
        ] {
            substitute(&mut svm, &ix, slot, key, code);
        }
    }

    warp_timestamp(&mut svm, a.proof.expiry);
    let resolve = a.resolve(a.user, 0);
    substitute(&mut svm, &resolve, 3, b.addresses.vault, associated);
    substitute(&mut svm, &resolve, 4, b.mint(0), invalid_mint);
    let mut replay = resolve.clone();
    replay.data = b.resolve(b.user, 0).data;
    reject(
        &mut svm,
        &user,
        &[&a, &b],
        &[replay],
        0,
        SorsError::InvalidProof,
    );
    ok(&mut svm, &user, resolve);
    let redeem = a.redeem(0, 1);
    substitute(&mut svm, &redeem, 3, b.addresses.vault, associated);
    let wrong_mint_and_claim = replace(replace(redeem.clone(), 4, b.mint(0)), 5, b.claim(0));
    reject(
        &mut svm,
        &user,
        &[&a, &b],
        &[wrong_mint_and_claim],
        0,
        SorsError::NotWinningOutcome,
    );
    substitute(&mut svm, &redeem, 7, token_2022, WRONG_PROGRAM);
    let exit = a.exit(Some(0), 1, 0);
    substitute(&mut svm, &exit, 3, b.addresses.vault, associated);
    substitute(&mut svm, &exit, 4, b.addresses.lp_mint, seeds);
    substitute(&mut svm, &exit, 7, b.mint(0), invalid_mint);
    substitute(&mut svm, &exit, 8, token_2022, WRONG_PROGRAM);
}

#[test]
fn clock_boundaries_cover_all_time_gated_instructions() {
    for delta in [-1, 0, 1] {
        let (mut svm, user) = environment();
        let outsider = funded_signer(&mut svm);
        let funding = funded(&mut svm, &user, 1);
        let open = funded(&mut svm, &user, 2);
        let incomplete = Market::new(user.pubkey(), 3, 8);
        let uncreated = Market::new(user.pubkey(), 4, 8);
        let cancel = Market::new(user.pubkey(), 5, 8);
        ok(&mut svm, &user, cancel.initialize(5));
        ok(&mut svm, &user, incomplete.initialize(3));
        ok(&mut svm, &user, open_group_ix(open.user, open.addresses));
        ok(&mut svm, &user, split(&open, 50_000));
        escrow_stage(&mut svm, &user, &open, MASK);
        ok(&mut svm, &user, open.activate(MASK));
        create_ata(&mut svm, &user, open.user, open.wrapper_mint(MASK));
        ok(&mut svm, &user, open.convert(MASK, 10_000, true));
        ok(&mut svm, &user, open.initialize_wrapper(0b111));
        escrow_stage(&mut svm, &user, &open, 0b1111);

        warp_timestamp(&mut svm, open.proof.expiry + delta);
        let timed = [
            (uncreated.initialize(4), SorsError::InvalidExpiry),
            (
                initialize_atom_ix(incomplete.user, incomplete.addresses, 0),
                SorsError::Expired,
            ),
            (
                lp_deposit_ix(funding.user, funding.addresses, 10),
                SorsError::Expired,
            ),
            (
                lp_withdraw_funding_ix(funding.user, funding.addresses, 10, 10),
                SorsError::Expired,
            ),
            (
                open_group_ix(funding.user, funding.addresses),
                SorsError::Expired,
            ),
            (open.initialize_wrapper(0b11), SorsError::Expired),
            (open.initialize_escrow(0b111, 0), SorsError::Expired),
            (open.activate(0b1111), SorsError::Expired),
            (open.convert(MASK, 1_000, true), SorsError::Expired),
        ]
        .into_iter()
        .chain(market_trades(&open).map(|ix| (ix, SorsError::Expired)));
        let markets = [&funding, &open, &incomplete, &uncreated, &cancel];
        for (ix, error) in timed {
            if delta < 0 {
                ok(&mut svm, &user, ix);
            } else {
                reject(&mut svm, &user, &markets, &[ix], 0, error);
            }
        }
        assert_eq!(open.group(&svm).status, GroupStatus::Open);
        let user_claim_before = token_balance(&svm, open.claim(0));
        ok(&mut svm, &user, open.convert(MASK, 1_000, false));
        assert_eq!(
            token_balance(&svm, open.claim(0)),
            user_claim_before + 1_000
        );
        let freeze = open.freeze(outsider.pubkey());
        let resolve = open.resolve(outsider.pubkey(), 0);
        let cancellation = cancel_group_ix(outsider.pubkey(), cancel.addresses.group);
        if delta < 0 {
            reject(
                &mut svm,
                &outsider,
                &markets,
                &[cancellation],
                0,
                SorsError::InvalidAuthority,
            );
            for ix in [freeze, resolve] {
                reject(
                    &mut svm,
                    &outsider,
                    &markets,
                    &[ix],
                    0,
                    SorsError::NotExpired,
                );
            }
        } else {
            ok(&mut svm, &outsider, cancellation);
            assert_eq!(cancel.group(&svm).status, GroupStatus::Canceled);
            // Resolve is also allowed without a persisted freeze.
            if delta == 0 {
                ok(&mut svm, &outsider, freeze);
                assert_eq!(open.group(&svm).status, GroupStatus::Frozen);
                ok(&mut svm, &user, open.convert(MASK, 1_000, false));
            } else {
                let freezing = funded_before_expiry(&mut svm, &user, open.proof.expiry);
                ok(&mut svm, &outsider, freezing.freeze(outsider.pubkey()));
                assert_eq!(freezing.group(&svm).status, GroupStatus::Frozen);
            }
            ok(&mut svm, &outsider, resolve);
            assert_eq!(open.group(&svm).status, GroupStatus::Resolved);
        }
    }
}

fn funded_before_expiry(svm: &mut LiteSVM, user: &Keypair, expiry: i64) -> Market {
    warp_timestamp(svm, expiry - 1);
    let market = funded(svm, user, 6);
    ok(svm, user, open_group_ix(market.user, market.addresses));
    warp_timestamp(svm, expiry + 1);
    market
}
