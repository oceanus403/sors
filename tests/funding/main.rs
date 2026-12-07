//! Funding instruction tests (LiteSVM).

use anchor_lang::error::ErrorCode;
use anchor_lang::prelude::Pubkey;
use anchor_lang::solana_program::{program_option::COption, system_program};
use anchor_lang::AccountDeserialize;
use anchor_spl::token::{self, spl_token};
use litesvm::LiteSVM;
use solana_signer::Signer;
use solana_transaction::{AccountMeta, Instruction, InstructionError, TransactionError};
use sors::{instruction, Config, Group, GroupStatus, SorsError, MAX_FAUCET_AMOUNT, MAX_QUANTITY};
use sors_tests::*;

const NOW: i64 = 100;
const EXPIRY: i64 = 200;
const CASH: u64 = 2_000_000;
const RESERVE: u64 = 250_000;

fn params(group_id: u64) -> instruction::InitializeGroup {
    instruction::InitializeGroup {
        group_id,
        asset_label: "SORS".into(),
        expiry: EXPIRY,
        strikes: vec![1_000],
        b: 1_000_000,
        fee_bps: 20,
        root: [42; 32],
        depth: 0,
        leaf_index: 0,
    }
}

fn send(svm: &mut LiteSVM, payer: &Keypair, ix: Instruction) {
    transact(svm, payer, &[], &[ix]).expect("instruction succeeds");
}

fn rejects(svm: &mut LiteSVM, payer: &Keypair, ix: Instruction, code: impl Into<u32>) {
    let keys: Vec<_> = ix
        .accounts
        .iter()
        .filter(|a| a.pubkey != payer.pubkey())
        .map(|a| a.pubkey)
        .collect();
    rejects_transaction(svm, payer, &[ix], &keys, 0, code.into());
}

fn rejects_transaction(
    svm: &mut LiteSVM,
    payer: &Keypair,
    ixs: &[Instruction],
    keys: &[Pubkey],
    index: u8,
    code: u32,
) {
    let snapshot = |svm: &LiteSVM| {
        keys.iter()
            .map(|key| svm.get_account(key))
            .collect::<Vec<_>>()
    };
    let before = snapshot(svm);
    let failure = transact(svm, payer, &[], ixs).expect_err("instruction must reject");
    assert_eq!(
        failure.err,
        TransactionError::InstructionError(index, InstructionError::Custom(code)),
        "{}",
        failure.meta.pretty_logs(),
    );
    assert_eq!(snapshot(svm), before, "rejection must not modify accounts");
}

fn user_with_cash(svm: &mut LiteSVM, amount: u64) -> Keypair {
    let user = funded_signer(svm);
    create_ata(svm, &user, user.pubkey(), test_mint_address());
    send(svm, &user, faucet_ix(user.pubkey(), amount));
    user
}

fn setup() -> (LiteSVM, Keypair) {
    let mut svm = svm();
    let creator = funded_signer(&mut svm);
    warp_timestamp(&mut svm, NOW);
    send(&mut svm, &creator, initialize_config_ix(creator.pubkey()));
    create_ata(&mut svm, &creator, creator.pubkey(), test_mint_address());
    send(&mut svm, &creator, faucet_ix(creator.pubkey(), CASH));
    (svm, creator)
}

fn group(svm: &LiteSVM, addrs: GroupAddresses) -> Group {
    let account = svm.get_account(&addrs.group).expect("group exists");
    assert_eq!(account.owner, sors::ID);
    Group::try_deserialize(&mut account.data.as_slice()).expect("valid group")
}

fn balances(svm: &LiteSVM, user: Pubkey, addrs: GroupAddresses) -> [u64; 4] {
    [
        token_balance(svm, ata(user, test_mint_address())),
        token_balance(svm, addrs.vault),
        token_balance(svm, ata(user, addrs.lp_mint)),
        read_mint(svm, addrs.lp_mint).supply,
    ]
}

fn assert_mint(svm: &LiteSVM, address: Pubkey, authority: Pubkey, supply: u64) {
    let mint = read_mint(svm, address);
    assert_eq!(mint.decimals, 6);
    assert_eq!(mint.mint_authority, COption::Some(authority));
    assert_eq!(mint.freeze_authority, COption::None);
    assert_eq!(mint.supply, supply);
}

#[test]
fn config_and_faucet_are_canonical_and_bounded() {
    let (mut svm, user) = setup();
    let key = user.pubkey();
    let config_account = svm.get_account(&config_address()).unwrap();
    let config = Config::try_deserialize(&mut config_account.data.as_slice()).unwrap();
    assert_eq!(config_account.owner, sors::ID);
    assert_eq!(config.version, sors::STATE_VERSION);
    assert_eq!(config.test_mint, test_mint_address());
    assert_eq!(
        Pubkey::create_program_address(&[sors::CONFIG_SEED, &[config.bump]], &sors::ID).unwrap(),
        config_address()
    );
    assert_eq!(
        Pubkey::create_program_address(
            &[sors::TEST_MINT_SEED, &[config.test_mint_bump]],
            &sors::ID
        )
        .unwrap(),
        test_mint_address()
    );
    rejects(
        &mut svm,
        &user,
        initialize_config_ix(key),
        SorsError::AlreadyInitialized,
    );
    assert_mint(&svm, test_mint_address(), config_address(), CASH);
    for amount in [0, MAX_FAUCET_AMOUNT + 1] {
        rejects(
            &mut svm,
            &user,
            faucet_ix(key, amount),
            SorsError::InvalidAmount,
        );
    }
    send(&mut svm, &user, faucet_ix(key, MAX_FAUCET_AMOUNT));
    assert_mint(
        &svm,
        test_mint_address(),
        config_address(),
        CASH + MAX_FAUCET_AMOUNT,
    );
    assert_eq!(
        token_balance(&svm, ata(key, test_mint_address())),
        CASH + MAX_FAUCET_AMOUNT
    );
    let other = user_with_cash(&mut svm, 1);
    let mut wrong = faucet_ix(key, 1);
    wrong.accounts[3].pubkey = ata(other.pubkey(), test_mint_address());
    rejects(&mut svm, &user, wrong, SorsError::InvalidAuthority);
    let alternate = ata(other.pubkey(), test_mint_address());
    send(
        &mut svm,
        &other,
        spl_token::instruction::set_authority(
            &token::ID,
            &alternate,
            Some(&key),
            spl_token::instruction::AuthorityType::AccountOwner,
            &other.pubkey(),
            &[],
        )
        .unwrap(),
    );
    let mut wrong = faucet_ix(key, 1);
    wrong.accounts[3].pubkey = alternate;
    rejects(&mut svm, &user, wrong, SorsError::InvalidAccount);
    let addrs = create_funded_group(&mut svm, &user, params(1), 1);
    let mut wrong = faucet_ix(key, 1);
    wrong.accounts[2].pubkey = addrs.lp_mint;
    rejects(&mut svm, &user, wrong, SorsError::InvalidMint);
    let mut wrong = initialize_group_ix(key, params(2));
    wrong.accounts[2].pubkey = addrs.lp_mint;
    rejects(&mut svm, &user, wrong, SorsError::InvalidMint);
    let mut wrong = faucet_ix(key, 1);
    wrong.accounts[3].pubkey = ata(key, addrs.lp_mint);
    rejects(&mut svm, &user, wrong, SorsError::InvalidMint);
    for id in [anchor_spl::token_2022::ID, system_program::ID] {
        let mut wrong = faucet_ix(key, 1);
        wrong.accounts[4].pubkey = id;
        rejects(&mut svm, &user, wrong, SorsError::InvalidTokenProgram);
    }
    let mut wrong = initialize_group_ix(key, params(2));
    wrong.accounts[6].pubkey = anchor_spl::token_2022::ID;
    rejects(&mut svm, &user, wrong, ErrorCode::InvalidProgramId as u32);
    let mut wrong = faucet_ix(key, 1);
    wrong
        .accounts
        .push(AccountMeta::new_readonly(other.pubkey(), false));
    rejects(&mut svm, &user, wrong, SorsError::MalformedAccountList);
    let mut wrong = faucet_ix(other.pubkey(), 1);
    wrong.accounts[0].is_signer = false;
    rejects(&mut svm, &user, wrong, ErrorCode::AccountNotSigner as u32);
}

#[test]
fn group_validation_is_atomic_and_stores_fixed_parameters() {
    let (mut svm, creator) = setup();
    let key = creator.pubkey();
    let mut cases = Vec::new();
    macro_rules! invalid {
        ($field:ident, $value:expr, $error:ident) => {{
            let mut args = params(3);
            args.$field = $value;
            cases.push((args, SorsError::$error));
        }};
    }
    invalid!(strikes, vec![], InvalidOutcomeCount);
    invalid!(strikes, (1..=8).collect(), InvalidOutcomeCount);
    invalid!(strikes, vec![0], InvalidStrikes);
    invalid!(strikes, vec![1, 1], InvalidStrikes);
    invalid!(strikes, vec![2, 1], InvalidStrikes);
    invalid!(b, 999_999, InvalidLiquidity);
    invalid!(b, 1_000_000_000_001, InvalidLiquidity);
    invalid!(fee_bps, 101, InvalidFee);
    invalid!(expiry, NOW - 1, InvalidExpiry);
    invalid!(expiry, NOW, InvalidExpiry);
    invalid!(asset_label, String::new(), InvalidAssetLabel);
    invalid!(asset_label, "abcdefghijklz".into(), InvalidAssetLabel);
    invalid!(asset_label, "é".into(), InvalidAssetLabel);
    invalid!(depth, 17, InvalidCommitment);
    invalid!(depth, u8::MAX, InvalidCommitment);
    invalid!(leaf_index, 1, InvalidCommitment);
    invalid!(root, [0; 32], InvalidCommitment);
    for (args, code) in cases {
        rejects(&mut svm, &creator, initialize_group_ix(key, args), code);
    }
    let mut args = params(3);
    args.asset_label = "ABCDEFGHIJKL".into();
    args.expiry = NOW + 1;
    args.strikes = (1..=7).collect();
    args.b = 1_000_000_000_000;
    args.fee_bps = 100;
    args.depth = 16;
    args.leaf_index = 65_536;
    rejects(
        &mut svm,
        &creator,
        initialize_group_ix(key, args),
        SorsError::InvalidCommitment,
    );
    let mut args = params(3);
    args.asset_label = "ABCDEFGHIJKL".into();
    args.expiry = NOW + 1;
    args.strikes = (1..=7).collect();
    args.b = 1_000_000_000_000;
    args.fee_bps = 100;
    args.depth = 16;
    args.leaf_index = 65_535;
    let addrs = GroupAddresses::new(key, 3);
    assert_eq!(svm.get_account(&addrs.group), None);
    assert_eq!(svm.get_account(&addrs.vault), None);
    assert_eq!(svm.get_account(&addrs.lp_mint), None);
    assert_eq!(
        create_ata(&mut svm, &creator, addrs.group, test_mint_address()),
        addrs.vault
    );
    send(&mut svm, &creator, initialize_group_ix(key, args));
    rejects(
        &mut svm,
        &creator,
        initialize_group_ix(key, params(3)),
        SorsError::AlreadyInitialized,
    );
    let g = group(&svm, addrs);
    assert_eq!(g.version, sors::STATE_VERSION);
    assert_eq!((g.creator, g.group_id, g.expiry), (key, 3, NOW + 1));
    assert_eq!((g.asset_label_len, g.asset_label), (12, *b"ABCDEFGHIJKL"));
    assert_eq!((g.n, g.strikes), (8, [1, 2, 3, 4, 5, 6, 7]));
    assert_eq!((g.b, g.fee_bps), (1_000_000_000_000, 100));
    assert_eq!((g.depth, g.leaf_index, g.root), (16, 65_535, [42; 32]));
    assert_eq!((g.status, g.q, g.l), (GroupStatus::Funding, [0; 8], [0; 8]));
    assert_eq!((g.winner, g.terminal_price), (None, None));
    assert_eq!((g.atom_init_mask, g.atom_mint_bumps), (0, [0; 8]));
    assert_eq!(token_balance(&svm, addrs.vault), 0);
    assert_mint(&svm, addrs.lp_mint, addrs.group, 0);
    for index in 0..8 {
        send(&mut svm, &creator, initialize_atom_ix(key, addrs, index));
        assert_mint(&svm, addrs.atom_mint(index), addrs.group, 0);
    }
    assert_eq!(group(&svm, addrs).atom_init_mask, 255);
}

#[test]
fn funding_uses_live_reserve_and_share_supply_and_locks_when_open() {
    let (mut svm, creator) = setup();
    let key = creator.pubkey();
    let another = funded_signer(&mut svm);
    let addrs = GroupAddresses::new(key, 1);
    send(&mut svm, &creator, initialize_group_ix(key, params(1)));
    rejects(
        &mut svm,
        &creator,
        open_group_ix(key, addrs),
        SorsError::NotInitialized,
    );
    rejects(
        &mut svm,
        &another,
        initialize_atom_ix(another.pubkey(), addrs, 0),
        SorsError::InvalidAuthority,
    );
    rejects(
        &mut svm,
        &creator,
        initialize_atom_ix(key, addrs, 2),
        SorsError::InvalidIndex,
    );
    for index in 0..2 {
        send(&mut svm, &creator, initialize_atom_ix(key, addrs, index));
    }
    rejects(
        &mut svm,
        &creator,
        initialize_atom_ix(key, addrs, 1),
        SorsError::AlreadyInitialized,
    );
    assert_eq!(group(&svm, addrs).atom_init_mask, 3);
    for index in 0..2 {
        let g = group(&svm, addrs);
        assert_eq!(
            sors::validation::atom_mint_address(&g, &addrs.group, index).unwrap(),
            addrs.atom_mint(index as u8)
        );
    }
    let lp = create_ata(&mut svm, &creator, key, addrs.lp_mint);
    send(&mut svm, &creator, lp_deposit_ix(key, addrs, RESERVE - 1));
    assert_eq!(
        balances(&svm, key, addrs),
        [CASH - RESERVE + 1, RESERVE - 1, RESERVE - 1, RESERVE - 1]
    );
    rejects(
        &mut svm,
        &creator,
        open_group_ix(key, addrs),
        SorsError::InsufficientReserve,
    );
    rejects(
        &mut svm,
        &another,
        open_group_ix(another.pubkey(), addrs),
        SorsError::InvalidAuthority,
    );
    let mut unsigned = open_group_ix(key, addrs);
    unsigned.accounts[0].is_signer = false;
    rejects(
        &mut svm,
        &another,
        unsigned,
        ErrorCode::AccountNotSigner as u32,
    );
    send(
        &mut svm,
        &creator,
        spl_token::instruction::burn(&token::ID, &lp, &addrs.lp_mint, &key, &[], RESERVE - 1)
            .unwrap(),
    );
    send(
        &mut svm,
        &creator,
        transfer(ata(key, test_mint_address()), addrs.vault, key, 1),
    );
    assert_eq!(balances(&svm, key, addrs), [CASH - RESERVE, RESERVE, 0, 0]);
    rejects(
        &mut svm,
        &creator,
        open_group_ix(key, addrs),
        SorsError::InsufficientBalance,
    );
    warp_timestamp(&mut svm, EXPIRY - 1);
    send(&mut svm, &creator, lp_deposit_ix(key, addrs, 1));
    send(&mut svm, &creator, open_group_ix(key, addrs));
    assert_eq!(group(&svm, addrs).status, GroupStatus::Open);
    assert_eq!(
        balances(&svm, key, addrs),
        [CASH - RESERVE - 1, RESERVE + 1, 1, 1]
    );
    rejects(
        &mut svm,
        &creator,
        open_group_ix(key, addrs),
        SorsError::InvalidStatus,
    );
    rejects(
        &mut svm,
        &creator,
        cancel_group_ix(key, addrs.group),
        SorsError::InvalidStatus,
    );
    rejects(
        &mut svm,
        &creator,
        initialize_atom_ix(key, addrs, 0),
        SorsError::InvalidStatus,
    );
    for now in [EXPIRY - 1, EXPIRY, EXPIRY + 1] {
        warp_timestamp(&mut svm, now);
        rejects(
            &mut svm,
            &creator,
            lp_deposit_ix(key, addrs, 1),
            SorsError::InvalidStatus,
        );
        rejects(
            &mut svm,
            &creator,
            lp_withdraw_funding_ix(key, addrs, 1, 1),
            SorsError::InvalidStatus,
        );
    }
}

#[test]
fn funding_closes_at_expiry_and_cancellation_preserves_funds() {
    let (mut svm, creator) = setup();
    let key = creator.pubkey();
    let other = funded_signer(&mut svm);
    let a = create_funded_group(&mut svm, &creator, params(1), RESERVE);
    let b = create_funded_group(&mut svm, &creator, params(2), RESERVE);
    let c = create_funded_group(&mut svm, &creator, params(3), RESERVE);
    let d = create_funded_group(&mut svm, &creator, params(4), RESERVE);
    warp_timestamp(&mut svm, EXPIRY - 1);
    send(&mut svm, &creator, open_group_ix(key, d));
    assert_eq!(group(&svm, d).status, GroupStatus::Open);
    assert_eq!(
        balances(&svm, key, d),
        [CASH - 4 * RESERVE, RESERVE, RESERVE, RESERVE]
    );
    rejects(
        &mut svm,
        &other,
        cancel_group_ix(other.pubkey(), a.group),
        SorsError::InvalidAuthority,
    );
    send(&mut svm, &creator, lp_withdraw_funding_ix(key, a, 1, 1));
    assert_eq!(
        balances(&svm, key, a),
        [
            CASH - 4 * RESERVE + 1,
            RESERVE - 1,
            RESERVE - 1,
            RESERVE - 1
        ]
    );
    send(&mut svm, &creator, cancel_group_ix(key, a.group));
    assert_eq!(group(&svm, a).status, GroupStatus::Canceled);
    rejects(
        &mut svm,
        &creator,
        lp_withdraw_funding_ix(key, a, 1, 1),
        SorsError::InvalidStatus,
    );
    for now in [EXPIRY, EXPIRY + 1] {
        warp_timestamp(&mut svm, now);
        rejects(
            &mut svm,
            &creator,
            lp_deposit_ix(key, c, 1),
            SorsError::Expired,
        );
        rejects(
            &mut svm,
            &creator,
            lp_withdraw_funding_ix(key, c, 1, 1),
            SorsError::Expired,
        );
        rejects(
            &mut svm,
            &creator,
            open_group_ix(key, c),
            SorsError::Expired,
        );
        rejects(
            &mut svm,
            &creator,
            initialize_atom_ix(key, c, 0),
            SorsError::Expired,
        );
        let target = if now == EXPIRY { b } else { c };
        send(
            &mut svm,
            &other,
            cancel_group_ix(other.pubkey(), target.group),
        );
        assert_eq!(group(&svm, target).status, GroupStatus::Canceled);
        assert_eq!(
            balances(&svm, key, target),
            [CASH - 4 * RESERVE + 1, RESERVE, RESERVE, RESERVE]
        );
        rejects(
            &mut svm,
            &other,
            cancel_group_ix(other.pubkey(), target.group),
            SorsError::InvalidStatus,
        );
    }
}

fn transfer(source: Pubkey, destination: Pubkey, owner: Pubkey, amount: u64) -> Instruction {
    spl_token::instruction::transfer(&token::ID, &source, &destination, &owner, &[], amount)
        .unwrap()
}

#[test]
fn funding_is_one_to_one_accepts_transferred_shares_and_isolates_groups() {
    let (mut svm, alice) = setup();
    let key = alice.pubkey();
    let bob = user_with_cash(&mut svm, CASH);
    let a = create_funded_group(&mut svm, &alice, params(1), 10);
    let b = create_funded_group(&mut svm, &alice, params(2), 20);
    let bob_lp = create_ata(&mut svm, &bob, bob.pubkey(), a.lp_mint);
    assert_eq!(balances(&svm, key, a), [CASH - 30, 10, 10, 10]);
    for amount in [0, MAX_QUANTITY + 1] {
        rejects(
            &mut svm,
            &alice,
            lp_deposit_ix(key, a, amount),
            SorsError::InvalidAmount,
        );
        rejects(
            &mut svm,
            &alice,
            lp_withdraw_funding_ix(key, a, amount, 0),
            SorsError::InvalidAmount,
        );
    }
    rejects(
        &mut svm,
        &alice,
        lp_deposit_ix(key, a, CASH),
        SorsError::InsufficientBalance,
    );
    rejects(
        &mut svm,
        &alice,
        lp_withdraw_funding_ix(key, a, 11, 0),
        SorsError::InsufficientBalance,
    );
    rejects(
        &mut svm,
        &alice,
        lp_withdraw_funding_ix(key, a, 10, 11),
        SorsError::SlippageExceeded,
    );
    let mut wrong = lp_withdraw_funding_ix(bob.pubkey(), a, 1, 1);
    wrong.accounts[6].pubkey = ata(key, a.lp_mint);
    rejects(&mut svm, &bob, wrong, SorsError::InvalidAuthority);
    for (slot, replacement, code) in [
        (3, b.vault, SorsError::InvalidAuthority),
        (4, b.lp_mint, SorsError::InvalidMint),
        (5, ata(key, b.lp_mint), SorsError::InvalidMint),
        (6, ata(key, b.lp_mint), SorsError::InvalidMint),
        (
            7,
            anchor_spl::token_2022::ID,
            SorsError::InvalidTokenProgram,
        ),
    ] {
        let mut deposit = lp_deposit_ix(key, a, 1);
        deposit.accounts[slot].pubkey = replacement;
        rejects(&mut svm, &alice, deposit, code);
        let mut withdraw = lp_withdraw_funding_ix(key, a, 1, 1);
        withdraw.accounts[slot].pubkey = replacement;
        rejects(&mut svm, &alice, withdraw, code);
    }
    let mut open = open_group_ix(key, a);
    open.accounts[3].pubkey = b.vault;
    rejects(&mut svm, &alice, open, SorsError::InvalidAuthority);
    let mut open = open_group_ix(key, a);
    open.accounts[4].pubkey = b.lp_mint;
    rejects(&mut svm, &alice, open, SorsError::InvalidMint);
    let mut duplicate = lp_deposit_ix(key, a, 1);
    duplicate.accounts[5].pubkey = a.vault;
    rejects(
        &mut svm,
        &alice,
        duplicate,
        ErrorCode::ConstraintDuplicateMutableAccount as u32,
    );
    rejects_transaction(
        &mut svm,
        &alice,
        &[
            lp_deposit_ix(key, a, 2),
            lp_withdraw_funding_ix(key, a, 1, 2),
        ],
        &[
            a.group,
            a.vault,
            a.lp_mint,
            ata(key, a.lp_mint),
            ata(key, test_mint_address()),
        ],
        1,
        SorsError::SlippageExceeded.into(),
    );
    send(
        &mut svm,
        &alice,
        transfer(ata(key, a.lp_mint), bob_lp, key, 4),
    );
    send(
        &mut svm,
        &bob,
        lp_withdraw_funding_ix(bob.pubkey(), a, 4, 4),
    );
    assert_eq!(balances(&svm, bob.pubkey(), a), [CASH + 4, 6, 0, 6]);
    send(&mut svm, &alice, lp_withdraw_funding_ix(key, a, 6, 0));
    assert_eq!(balances(&svm, key, a), [CASH - 24, 0, 0, 0]);
    assert_eq!(balances(&svm, key, b), [CASH - 24, 20, 20, 20]);
}
