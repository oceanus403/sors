//! trading instruction tests (LiteSVM).

use anchor_lang::prelude::{ProgramError, Pubkey};
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program_pack::Pack;
use anchor_lang::{AccountDeserialize, Event, InstructionData};
use anchor_spl::token::spl_token::{
    self,
    error::TokenError,
    state::{Account as TokenAccount, AccountState},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use litesvm::{
    types::{FailedTransactionMetadata, TransactionMetadata},
    LiteSVM,
};
use solana_signer::Signer;
use sors::constants::{MAX_ATOMS, MAX_QUANTITY};
use sors::errors::SorsError;
use sors::events::{SetMerged, SetSplit, Traded};
use sors::state::{Group, GroupStatus};
use sors::{accounts, instruction};
use sors_math::{project_prices, quote_trade, reserve_bound, Side};
use sors_tests::{
    config_address, create_ata, create_funded_group, faucet_ix, funded_signer, initialize_atom_ix,
    initialize_config_ix, initialize_group_ix, open_group_ix, read_mint, sors_instruction,
    test_mint_address, token_balance, transact, warp_timestamp, GroupAddresses, Keypair,
};

const B: u64 = 4_000_000;
const EXPIRY: i64 = 100;
const USER_FUNDS: u64 = 20_000_000;

fn group_args(group_id: u64, n: u8, fee_bps: u16) -> instruction::InitializeGroup {
    instruction::InitializeGroup {
        group_id,
        asset_label: "SORS".into(),
        expiry: EXPIRY,
        strikes: (1..u64::from(n)).collect(),
        b: B,
        fee_bps,
        root: [42; 32],
        depth: 0,
        leaf_index: 0,
    }
}

#[derive(Debug, PartialEq, Eq)]
struct Snapshot {
    q: [i64; MAX_ATOMS],
    l: [u64; MAX_ATOMS],
    vault: u64,
    collateral: u64,
    atoms: Vec<u64>,
    supplies: Vec<u64>,
}

struct Market {
    svm: LiteSVM,
    user: Keypair,
    group: Pubkey,
    vault: Pubkey,
    collateral: Pubkey,
    atoms: Vec<(Pubkey, Pubkey)>,
}

impl Market {
    fn new(n: u8, fee_bps: u16) -> Self {
        let (mut market, addrs) = Self::funded(n, fee_bps);
        let owner = market.user.pubkey();
        market
            .send(open_group_ix(owner, addrs))
            .expect("open group");
        market
    }

    fn funded(n: u8, fee_bps: u16) -> (Self, GroupAddresses) {
        let mut svm = sors_tests::svm();
        let user = funded_signer(&mut svm);
        let owner = user.pubkey();
        warp_timestamp(&mut svm, EXPIRY - 1);
        transact(&mut svm, &user, &[], &[initialize_config_ix(owner)]).expect("initialize config");
        let collateral = create_ata(&mut svm, &user, owner, test_mint_address());
        let reserve = reserve_bound(B, n as usize).unwrap();
        transact(
            &mut svm,
            &user,
            &[],
            &[faucet_ix(owner, reserve + USER_FUNDS)],
        )
        .expect("faucet");
        let addrs = create_funded_group(&mut svm, &user, group_args(42, n, fee_bps), reserve);
        let atoms = (0..n)
            .map(|index| {
                let mint = addrs.atom_mint(index);
                (mint, create_ata(&mut svm, &user, owner, mint))
            })
            .collect();
        (
            Self {
                svm,
                user,
                group: addrs.group,
                vault: addrs.vault,
                collateral,
                atoms,
            },
            addrs,
        )
    }

    fn inject_token_state(&mut self, key: Pubkey, edit: impl FnOnce(&mut TokenAccount)) {
        let mut account = self.svm.get_account(&key).unwrap();
        let mut token = TokenAccount::unpack(&account.data).unwrap();
        edit(&mut token);
        TokenAccount::pack(token, &mut account.data).unwrap();
        self.svm.set_account(key, account).unwrap();
    }

    fn group_state(&self) -> Group {
        Group::try_deserialize(&mut self.svm.get_account(&self.group).unwrap().data.as_slice())
            .unwrap()
    }

    fn snapshot(&self) -> Snapshot {
        let group = self.group_state();
        Snapshot {
            q: group.q,
            l: group.l,
            vault: token_balance(&self.svm, self.vault),
            collateral: token_balance(&self.svm, self.collateral),
            atoms: self
                .atoms
                .iter()
                .map(|&(_, ata)| token_balance(&self.svm, ata))
                .collect(),
            supplies: self
                .atoms
                .iter()
                .map(|&(mint, _)| read_mint(&self.svm, mint).supply)
                .collect(),
        }
    }

    fn set_time(&mut self, unix_timestamp: i64) {
        warp_timestamp(&mut self.svm, unix_timestamp);
    }

    fn trade(&self, args: impl InstructionData, mask: u16) -> Instruction {
        let mut ix = sors_instruction(
            accounts::Trade {
                user: self.user.pubkey(),
                config: config_address(),
                group: self.group,
                vault: self.vault,
                user_collateral: self.collateral,
                token_program: spl_token::ID,
            },
            args,
        );
        for (i, &(mint, ata)) in self.atoms.iter().enumerate() {
            if mask & (1 << i) != 0 {
                ix.accounts
                    .extend([AccountMeta::new(mint, false), AccountMeta::new(ata, false)]);
            }
        }
        ix
    }

    fn send(
        &mut self,
        ix: Instruction,
    ) -> Result<TransactionMetadata, Box<FailedTransactionMetadata>> {
        transact(&mut self.svm, &self.user, &[], &[ix])
    }

    fn ok(&mut self, ix: Instruction) -> TransactionMetadata {
        let result = self.send(ix).unwrap_or_else(|err| panic!("{err:?}"));
        let after = self.snapshot();
        for (&supply, &liability) in after.supplies.iter().zip(&after.l) {
            assert!(supply <= liability);
            assert!(after.vault >= liability);
        }
        result
    }

    fn rejects(&mut self, ix: Instruction, err: SorsError) {
        self.rejects_with(ix, err as u32 + anchor_lang::error::ERROR_CODE_OFFSET);
    }

    fn rejects_with(&mut self, ix: Instruction, code: u32) -> FailedTransactionMetadata {
        let before = self.snapshot();
        let failure = self.send(ix).unwrap_err();
        assert_eq!(
            failure.err,
            FailedTransactionMetadata::from(ProgramError::Custom(code)).err,
            "{:?}",
            failure.meta.logs
        );
        assert_eq!(self.snapshot(), before);
        *failure
    }
}

fn assert_event(meta: &TransactionMetadata, event: impl Event) {
    let expected = format!("Program data: {}", STANDARD.encode(event.data()));
    assert!(meta.logs.contains(&expected), "{:?}", meta.logs);
}

#[test]
fn protocol_example_and_slippage_boundaries() {
    let mut market = Market::new(4, 20);
    let before = market.snapshot();
    let amount = 1_000_000;
    let mask = 1;
    let initial_prices = project_prices(&before.q[..4], B).unwrap();
    assert_eq!(&initial_prices.numerators[..4], &[4_000_000; 4]);
    assert_eq!(initial_prices.denominator, 16_000_000);
    assert_eq!(before.vault, 1_500_000);

    for (limit, error) in [
        (344_437, SorsError::SlippageExceeded),
        (0, SorsError::InvalidAmount),
    ] {
        market.rejects(
            market.trade(
                instruction::Buy {
                    mask,
                    amount,
                    max_payment: limit,
                },
                mask,
            ),
            error,
        );
    }
    let buy = market.ok(market.trade(
        instruction::Buy {
            mask,
            amount,
            max_payment: 344_438,
        },
        mask,
    ));
    assert_event(
        &buy,
        Traded {
            group: market.group,
            trader: market.user.pubkey(),
            is_buy: true,
            mask,
            amount,
            gross: 343_750,
            fee: 688,
            cash: 344_438,
        },
    );
    let bought = market.snapshot();
    assert_eq!(bought.vault, 1_844_438);
    assert_eq!(bought.collateral, USER_FUNDS - 344_438);
    assert_eq!(bought.q, [1_000_000, 0, 0, 0, 0, 0, 0, 0]);
    assert_eq!(bought.l, [1_000_000, 0, 0, 0, 0, 0, 0, 0]);
    assert_eq!(bought.atoms, [1_000_000, 0, 0, 0]);
    assert_eq!(bought.supplies, bought.atoms);
    let prices = project_prices(&bought.q[..4], B).unwrap();
    assert_eq!(
        &prices.numerators[..4],
        &[7_000_000, 3_000_000, 3_000_000, 3_000_000]
    );
    assert_eq!(prices.denominator, 16_000_000);

    for (limit, error) in [
        (343_063, SorsError::SlippageExceeded),
        (0, SorsError::InvalidAmount),
    ] {
        market.rejects(
            market.trade(
                instruction::Sell {
                    mask,
                    amount,
                    min_receipt: limit,
                },
                mask,
            ),
            error,
        );
    }
    let sell = market.ok(market.trade(
        instruction::Sell {
            mask,
            amount,
            min_receipt: 343_062,
        },
        mask,
    ));
    assert_event(
        &sell,
        Traded {
            group: market.group,
            trader: market.user.pubkey(),
            is_buy: false,
            mask,
            amount,
            gross: -343_750,
            fee: 688,
            cash: 343_062,
        },
    );
    assert_eq!(
        market.snapshot(),
        Snapshot {
            vault: before.vault + 1_376,
            collateral: before.collateral - 1_376,
            ..before
        }
    );
}

#[test]
fn competing_buy_rejects_stale_quote_without_mutating_accounts() {
    let mut market = Market::new(4, 20);
    let before = market.snapshot();
    let quote = |snapshot: &Snapshot| {
        quote_trade(
            &snapshot.q[..4],
            &snapshot.l[..4],
            B,
            20,
            1,
            1_000_000,
            Side::Buy,
        )
        .unwrap()
    };
    let limit = quote(&before).cash;
    assert_eq!(limit, 344_438);
    let stale = market.trade(
        instruction::Buy {
            mask: 1,
            amount: 1_000_000,
            max_payment: limit,
        },
        1,
    );

    let competitor = funded_signer(&mut market.svm);
    let trader = competitor.pubkey();
    let collateral = create_ata(&mut market.svm, &competitor, trader, test_mint_address());
    let atom = create_ata(&mut market.svm, &competitor, trader, market.atoms[0].0);
    transact(
        &mut market.svm,
        &competitor,
        &[],
        &[faucet_ix(trader, USER_FUNDS)],
    )
    .unwrap();
    let mut competing_buy = stale.clone();
    competing_buy.accounts[0].pubkey = trader;
    competing_buy.accounts[4].pubkey = collateral;
    competing_buy.accounts[7].pubkey = atom;
    transact(&mut market.svm, &competitor, &[], &[competing_buy]).unwrap();

    let after = market.snapshot();
    assert_eq!(after.vault, 1_844_438);
    assert_eq!(after.collateral, USER_FUNDS);
    assert_eq!(after.atoms, [0; 4]);
    assert_eq!(after.supplies, [1_000_000, 0, 0, 0]);
    assert_eq!(quote(&after).cash, 532_313);
    assert_eq!(token_balance(&market.svm, collateral), USER_FUNDS - limit);
    assert_eq!(token_balance(&market.svm, atom), 1_000_000);

    let group_before = market.svm.get_account(&market.group).unwrap();
    market.rejects(stale, SorsError::SlippageExceeded);
    assert_eq!(market.svm.get_account(&market.group).unwrap(), group_before);
    assert_eq!(token_balance(&market.svm, collateral), USER_FUNDS - limit);
    assert_eq!(token_balance(&market.svm, atom), 1_000_000);
}

#[test]
fn full_set_parity_and_atomic_masks_at_outcome_bounds() {
    let amount = 200_000;
    for (n, mask, cash) in [(2, 0x01, 102_500), (8, 0x55, 110_000), (8, 0x7f, 179_375)] {
        let mut market = Market::new(n, 0);
        let all = (1 << n) - 1;
        let before = market.snapshot();
        let selected = |i| if mask & (1u16 << i) == 0 { 0 } else { amount };

        market.ok(market.trade(
            instruction::Buy {
                mask,
                amount,
                max_payment: cash + 1,
            },
            mask,
        ));
        let bought = market.snapshot();
        assert_eq!(bought.vault, before.vault + cash);
        assert_eq!(bought.collateral, before.collateral - cash);
        assert_eq!(bought.q, std::array::from_fn(|i| selected(i) as i64));
        assert_eq!(bought.l, std::array::from_fn(selected));
        assert_eq!(
            bought.atoms,
            (0..n as usize).map(selected).collect::<Vec<_>>()
        );
        assert_eq!(bought.supplies, bought.atoms);

        let amount = 1_000_000;
        let split = market.ok(market.trade(instruction::Split { amount }, all));
        assert_event(
            &split,
            SetSplit {
                group: market.group,
                user: market.user.pubkey(),
                amount,
            },
        );
        let split = market.snapshot();
        assert_eq!(split.q, bought.q);
        assert_eq!(
            split.l,
            std::array::from_fn(|i| { bought.l[i] + if i < n as usize { amount } else { 0 } })
        );
        assert_eq!(split.vault, bought.vault + amount);
        assert_eq!(split.collateral, bought.collateral - amount);
        assert_eq!(
            split.atoms,
            bought
                .atoms
                .iter()
                .map(|value| value + amount)
                .collect::<Vec<_>>()
        );
        assert_eq!(split.supplies, split.atoms);

        let merge = market.ok(market.trade(instruction::Merge { amount }, all));
        assert_event(
            &merge,
            SetMerged {
                group: market.group,
                user: market.user.pubkey(),
                amount,
            },
        );
        assert_eq!(market.snapshot(), bought);

        market.ok(market.trade(
            instruction::Sell {
                mask,
                amount: 200_000,
                min_receipt: cash - 1,
            },
            mask,
        ));
        assert_eq!(market.snapshot(), before);
    }
}

#[test]
fn expiry_blocks_all_trading_at_boundary() {
    let mut market = Market::new(2, 0);
    let amount = 100_000;
    let mask = 1;
    let all = 3;
    market.ok(market.trade(instruction::Split { amount }, all));
    market.set_time(EXPIRY);
    for ix in [
        market.trade(instruction::Split { amount }, all),
        market.trade(instruction::Merge { amount }, all),
        market.trade(
            instruction::Buy {
                mask,
                amount,
                max_payment: u64::MAX,
            },
            mask,
        ),
        market.trade(
            instruction::Sell {
                mask,
                amount,
                min_receipt: 1,
            },
            mask,
        ),
    ] {
        market.rejects(ix, SorsError::Expired);
    }
    assert_eq!(market.group_state().status, GroupStatus::Open);
    let (mut funding, _) = Market::funded(2, 0);
    funding.rejects(
        funding.trade(instruction::Merge { amount }, all),
        SorsError::InvalidStatus,
    );
}

#[test]
fn zero_quote_zero_payout_and_balance_rejections() {
    let mut market = Market::new(2, 20);
    market.rejects(
        market.trade(
            instruction::Sell {
                mask: 1,
                amount: 100_000,
                min_receipt: 1,
            },
            1,
        ),
        SorsError::InsufficientBalance,
    );
    market.rejects(
        market.trade(
            instruction::Split {
                amount: USER_FUNDS + 1,
            },
            3,
        ),
        SorsError::InsufficientBalance,
    );
    market.ok(market.trade(instruction::Split { amount: 3 }, 3));
    market.rejects(
        market.trade(
            instruction::Sell {
                mask: 1,
                amount: 1,
                min_receipt: 1,
            },
            1,
        ),
        SorsError::ZeroQuote,
    );
    market.rejects(
        market.trade(
            instruction::Sell {
                mask: 1,
                amount: 3,
                min_receipt: 1,
            },
            1,
        ),
        SorsError::ZeroPayout,
    );
    market.ok(market.trade(
        instruction::Buy {
            mask: 1,
            amount: 8_000_000,
            max_payment: u64::MAX,
        },
        1,
    ));
    assert_eq!(
        project_prices(&market.snapshot().q[..2], B)
            .unwrap()
            .numerators[1],
        0
    );
    market.rejects(
        market.trade(
            instruction::Buy {
                mask: 2,
                amount: 1_000_000,
                max_payment: u64::MAX,
            },
            2,
        ),
        SorsError::ZeroQuote,
    );
    for amount in [0, MAX_QUANTITY + 1] {
        market.rejects(
            market.trade(instruction::Split { amount }, 3),
            SorsError::InvalidAmount,
        );
    }
    for mask in [0, 3, 4] {
        market.rejects(
            market.trade(
                instruction::Buy {
                    mask,
                    amount: 100_000,
                    max_payment: u64::MAX,
                },
                0,
            ),
            SorsError::InvalidMask,
        );
    }
}

#[test]
fn malformed_or_substituted_remaining_accounts_reject_atomically() {
    let mut market = Market::new(4, 0);
    let mask = 0b0101;
    let buy = market.trade(
        instruction::Buy {
            mask,
            amount: 100_000,
            max_payment: u64::MAX,
        },
        mask,
    );
    let leg = buy.accounts.len() - 4;

    let mut missing = buy.clone();
    missing.accounts.pop();
    market.rejects(missing, SorsError::MalformedAccountList);

    let mut extra = buy.clone();
    extra
        .accounts
        .push(AccountMeta::new(market.atoms[1].0, false));
    market.rejects(extra, SorsError::MalformedAccountList);

    let mut out_of_order = buy.clone();
    out_of_order.accounts[leg..].rotate_left(2);
    market.rejects(out_of_order, SorsError::InvalidMint);

    let mut wrong_ata = buy.clone();
    wrong_ata.accounts[leg + 1] = AccountMeta::new(market.atoms[1].1, false);
    market.rejects(wrong_ata, SorsError::InvalidAccount);

    let mut readonly = buy.clone();
    readonly.accounts[leg].is_writable = false;
    market.rejects(readonly, SorsError::MalformedAccountList);

    let mut duplicate = buy.clone();
    duplicate.accounts[leg + 2] = duplicate.accounts[leg].clone();
    market.rejects(duplicate, SorsError::DuplicateAccount);

    let mut aliases_vault = buy.clone();
    aliases_vault.accounts[leg + 1] = AccountMeta::new(market.vault, false);
    market.rejects(aliases_vault, SorsError::DuplicateAccount);

    let owner = market.user.pubkey();
    let other_group = GroupAddresses::new(owner, 43);
    market
        .send(initialize_group_ix(owner, group_args(43, 4, 0)))
        .expect("initialize foreign group");
    market
        .send(initialize_atom_ix(owner, other_group, 0))
        .expect("initialize foreign atom");
    let mut foreign = buy;
    foreign.accounts[leg] = AccountMeta::new(other_group.atom_mint(0), false);
    market.rejects(foreign, SorsError::InvalidMint);
}

#[test]
fn direct_burn_preserves_liability_and_donation_does_not_entitle_extraction() {
    let mut market = Market::new(2, 0);
    let amount = 100_000;
    let (mint, ata) = market.atoms[0];
    let user = market.user.pubkey();
    let before = market.snapshot();
    market.ok(market.trade(instruction::Split { amount }, 3));
    market
        .ok(spl_token::instruction::burn(&spl_token::ID, &ata, &mint, &user, &[], amount).unwrap());
    let after_burn = market.snapshot();
    assert_eq!(after_burn.q, [0; MAX_ATOMS]);
    assert_eq!(after_burn.l, [amount, amount, 0, 0, 0, 0, 0, 0]);
    assert_eq!(after_burn.supplies, [0, amount]);
    assert_eq!(after_burn.atoms, [0, amount]);
    assert_eq!(after_burn.vault, before.vault + amount);
    market.rejects(
        market.trade(instruction::Merge { amount }, 3),
        SorsError::InsufficientBalance,
    );

    let donation = 50_000;
    market.ok(spl_token::instruction::transfer(
        &spl_token::ID,
        &market.collateral,
        &market.vault,
        &user,
        &[],
        donation,
    )
    .unwrap());
    let donated = market.snapshot();
    assert_eq!(donated.vault, after_burn.vault + donation);
    assert_eq!(donated.collateral, after_burn.collateral - donation);
    assert_eq!(donated.l, after_burn.l);
    assert_eq!(donated.q, after_burn.q);
    market.rejects(
        market.trade(instruction::Merge { amount }, 3),
        SorsError::InsufficientBalance,
    );
    market.ok(market.trade(instruction::Split { amount }, 3));
    market.ok(market.trade(instruction::Merge { amount }, 3));
    assert_eq!(market.snapshot(), donated);
}

#[test]
fn solvency_is_checked_before_and_after_execution() {
    let amount = 100_000;
    let mut market = Market::new(2, 0);
    // An unreserved fixture is pre-solvent while l=0, but a trade would make it insolvent.
    market.inject_token_state(market.vault, |vault| vault.amount = 0);
    market.rejects(
        market.trade(
            instruction::Buy {
                mask: 1,
                amount,
                max_payment: u64::MAX,
            },
            1,
        ),
        SorsError::SolvencyViolation,
    );
    let mut unbacked = Market::new(2, 0);
    unbacked.ok(unbacked.trade(instruction::Split { amount }, 3));
    unbacked.inject_token_state(unbacked.vault, |vault| vault.amount = 0);
    unbacked.rejects(
        unbacked.trade(instruction::Split { amount }, 3),
        SorsError::SolvencyViolation,
    );
}

#[test]
fn later_spl_leg_failure_rolls_back_prior_transfer_and_mint() {
    let mut market = Market::new(4, 20);
    let later_ata = market.atoms[1].1;
    // Force a failure inside the second mint CPI without changing the mint's authority.
    market.inject_token_state(later_ata, |atom| atom.state = AccountState::Frozen);

    let failure = market.rejects_with(
        market.trade(
            instruction::Buy {
                mask: 0b0011,
                amount: 100_000,
                max_payment: u64::MAX,
            },
            0b0011,
        ),
        TokenError::AccountFrozen as u32,
    );
    let token_success = format!("Program {} success", spl_token::ID);
    assert_eq!(
        failure
            .meta
            .logs
            .iter()
            .filter(|line| **line == token_success)
            .count(),
        2,
        "{:?}",
        failure.meta.logs
    );
}
