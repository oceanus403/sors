//! wrappers instruction tests (LiteSVM).

use anchor_lang::{
    prelude::Pubkey,
    solana_program::{
        instruction::{AccountMeta, Instruction},
        program_pack::Pack,
        system_instruction, system_program,
    },
    AccountDeserialize, InstructionData,
};
use anchor_spl::{
    associated_token::ID as ATA_PROGRAM,
    token::spl_token::{self, instruction as token_ix, state::Account as TokenAccount},
};
use litesvm::LiteSVM;
use solana_signer::Signer;
use solana_transaction::{InstructionError, TransactionError};
use sors::{
    accounts,
    constants::*,
    errors::SorsError,
    instruction,
    state::{Group, Wrapper},
    validation::{ata_address, mask_indices},
    ID,
};
use sors_tests::{
    config_address, create_ata, create_funded_group, faucet_ix, funded_signer,
    initialize_config_ix, open_group_ix, read_mint, sors_instruction as sors_ix, test_mint_address,
    token_balance as balance, transact, warp_timestamp, GroupAddresses, Keypair,
};

const EXPIRY: i64 = 100;
const INITIAL: u64 = 100;
const TRADER_CASH: u64 = 1_000_000;

struct Market {
    creator: Keypair,
    payer: Keypair,
    addrs: GroupAddresses,
    atoms: Vec<Pubkey>,
}

impl Market {
    fn new(svm: &mut LiteSVM, n: u8) -> Self {
        let market = Self::funded(svm, n);
        market.open(svm);
        market.split_initial(svm);
        market
    }

    fn funded(svm: &mut LiteSVM, n: u8) -> Self {
        warp_timestamp(svm, EXPIRY - 1);
        let creator = funded_signer(svm);
        let key = creator.pubkey();
        if svm.get_account(&config_address()).is_none() {
            transact(svm, &creator, &[], &[initialize_config_ix(key)]).unwrap();
        }
        create_ata(svm, &creator, key, test_mint_address());
        transact(svm, &creator, &[], &[faucet_ix(key, MIN_LIQUIDITY_B)]).unwrap();
        let addrs = create_funded_group(
            svm,
            &creator,
            instruction::InitializeGroup {
                group_id: 1,
                asset_label: "X".into(),
                expiry: EXPIRY,
                strikes: (1..u64::from(n)).collect(),
                b: MIN_LIQUIDITY_B,
                fee_bps: MAX_FEE_BPS,
                depth: 0,
                root: [1; 32],
                leaf_index: 0,
            },
            MIN_LIQUIDITY_B,
        );
        Self {
            creator,
            payer: funded_signer(svm),
            addrs,
            atoms: (0..n).map(|index| addrs.atom_mint(index)).collect(),
        }
    }

    fn open(&self, svm: &mut LiteSVM) {
        transact(
            svm,
            &self.creator,
            &[],
            &[open_group_ix(self.creator.pubkey(), self.addrs)],
        )
        .unwrap();
    }

    fn split_initial(&self, svm: &mut LiteSVM) {
        let user = self.user();
        create_ata(svm, &self.payer, user, test_mint_address());
        self.success(svm, faucet_ix(user, TRADER_CASH));
        for &mint in &self.atoms {
            create_ata(svm, &self.payer, user, mint);
        }
        let all = (1u16 << self.atoms.len()) - 1;
        self.success(svm, self.trade(all, instruction::Split { amount: INITIAL }));
    }

    fn user(&self) -> Pubkey {
        self.payer.pubkey()
    }

    fn group_state(&self, svm: &LiteSVM) -> Group {
        Group::try_deserialize(&mut svm.get_account(&self.addrs.group).unwrap().data.as_slice())
            .unwrap()
    }

    fn trade(&self, mask: u16, data: impl InstructionData) -> Instruction {
        let user = self.user();
        let mut ix = sors_ix(
            accounts::Trade {
                user,
                config: config_address(),
                group: self.addrs.group,
                vault: self.addrs.vault,
                user_collateral: ata_address(&user, &test_mint_address()),
                token_program: spl_token::ID,
            },
            data,
        );
        for i in mask_indices(mask) {
            let mint = self.atoms[i];
            ix.accounts.extend([
                AccountMeta::new(mint, false),
                AccountMeta::new(ata_address(&user, &mint), false),
            ]);
        }
        ix
    }

    fn keys(&self, mask: u16) -> (Pubkey, Pubkey) {
        let group = self.addrs.group.as_ref();
        let bytes = mask.to_le_bytes();
        (
            Pubkey::find_program_address(&[WRAPPER_SEED, group, &bytes], &ID).0,
            Pubkey::find_program_address(&[WRAP_MINT_SEED, group, &bytes], &ID).0,
        )
    }

    fn initialize(&self, mask: u16) -> Instruction {
        let (wrapper, wrapper_mint) = self.keys(mask);
        sors_ix(
            accounts::InitializeWrapper {
                payer: self.user(),
                group: self.addrs.group,
                wrapper,
                wrapper_mint,
                token_program: spl_token::ID,
                system_program: system_program::ID,
            },
            instruction::InitializeWrapper { mask },
        )
    }

    fn escrow(&self, mask: u16, index: u8) -> Instruction {
        let (wrapper, _) = self.keys(mask);
        let atom_mint = self.atoms[usize::from(index)];
        sors_ix(
            accounts::InitializeWrapperEscrow {
                payer: self.user(),
                group: self.addrs.group,
                wrapper,
                atom_mint,
                escrow: ata_address(&wrapper, &atom_mint),
                token_program: spl_token::ID,
                associated_token_program: ATA_PROGRAM,
                system_program: system_program::ID,
            },
            instruction::InitializeWrapperEscrow { index },
        )
    }

    fn activate(&self, mask: u16) -> Instruction {
        let (wrapper, _) = self.keys(mask);
        let mut ix = sors_ix(
            accounts::ActivateWrapper {
                signer: self.user(),
                group: self.addrs.group,
                wrapper,
            },
            instruction::ActivateWrapper {},
        );
        for i in mask_indices(mask) {
            let mint = self.atoms[i];
            ix.accounts.push(AccountMeta::new_readonly(mint, false));
            ix.accounts.push(AccountMeta::new_readonly(
                ata_address(&wrapper, &mint),
                false,
            ));
        }
        ix
    }

    fn convert(&self, mask: u16, amount: u64, wrap: bool) -> Instruction {
        let (wrapper, wrapper_mint) = self.keys(mask);
        let accounts = accounts::WrapClaims {
            user: self.user(),
            group: self.addrs.group,
            wrapper,
            wrapper_mint,
            user_wrapper: ata_address(&self.user(), &wrapper_mint),
            token_program: spl_token::ID,
        };
        let mut ix = if wrap {
            sors_ix(accounts, instruction::Wrap { amount })
        } else {
            sors_ix(accounts, instruction::Unwrap { amount })
        };
        for i in mask_indices(mask) {
            let mint = self.atoms[i];
            ix.accounts.push(AccountMeta::new_readonly(mint, false));
            ix.accounts
                .push(AccountMeta::new(ata_address(&self.user(), &mint), false));
            ix.accounts
                .push(AccountMeta::new(ata_address(&wrapper, &mint), false));
        }
        ix
    }

    fn success(&self, svm: &mut LiteSVM, ix: Instruction) {
        transact(svm, &self.payer, &[], &[ix]).unwrap();
    }

    fn setup(&self, svm: &mut LiteSVM, mask: u16) {
        self.success(svm, self.initialize(mask));
        for i in mask_indices(mask) {
            self.success(svm, self.escrow(mask, i as u8));
        }
        self.success(svm, self.activate(mask));
        create_ata(svm, &self.payer, self.user(), self.keys(mask).1);
    }

    fn reject(&self, svm: &mut LiteSVM, ixs: &[Instruction], at: u8, error: SorsError) {
        let watched: Vec<_> = ixs
            .iter()
            .flat_map(|ix| &ix.accounts)
            .map(|account| account.pubkey)
            .filter(|key| *key != self.user())
            .collect();
        let snapshot = |svm: &LiteSVM| {
            watched
                .iter()
                .map(|key| svm.get_account(key))
                .collect::<Vec<_>>()
        };
        let before = snapshot(svm);
        let err = transact(svm, &self.payer, &[], ixs).unwrap_err();
        assert_eq!(
            err.err,
            TransactionError::InstructionError(at, InstructionError::Custom(error.into())),
            "{err:?}"
        );
        assert_eq!(snapshot(svm), before);
    }

    fn assert_balances(&self, svm: &LiteSVM, mask: u16, supply: u64, selected: &[(u64, u64)]) {
        self.assert_wrapper_balances(svm, mask, supply, selected);
        let wrapper = self.keys(mask).0;
        let group = self.group_state(svm);
        assert_eq!(group.q, [0; MAX_ATOMS]);
        for (i, mint) in self.atoms.iter().enumerate() {
            assert_eq!(read_mint(svm, *mint).supply, INITIAL);
            assert_eq!(group.l[i], INITIAL);
            if mask & (1 << i) == 0 {
                assert_eq!(balance(svm, ata_address(&self.user(), mint)), INITIAL);
                assert!(svm.get_account(&ata_address(&wrapper, mint)).is_none());
            }
        }
    }

    fn assert_wrapper_balances(
        &self,
        svm: &LiteSVM,
        mask: u16,
        supply: u64,
        selected: &[(u64, u64)],
    ) {
        let (wrapper, wrapper_mint) = self.keys(mask);
        let wrapper_state =
            Wrapper::try_deserialize(&mut svm.get_account(&wrapper).unwrap().data.as_slice())
                .unwrap();
        assert_eq!(wrapper_state.group, self.addrs.group);
        assert_eq!(wrapper_state.mask, mask);
        assert_eq!(wrapper_state.escrow_init_mask, mask);
        assert!(wrapper_state.active);
        assert_eq!(read_mint(svm, wrapper_mint).supply, supply);
        assert_eq!(
            balance(svm, ata_address(&self.user(), &wrapper_mint)),
            supply
        );
        assert_eq!(selected.len(), mask.count_ones() as usize);
        for (i, &(user, escrow)) in mask_indices(mask).zip(selected) {
            assert_eq!(
                balance(svm, ata_address(&self.user(), &self.atoms[i])),
                user
            );
            assert_eq!(balance(svm, ata_address(&wrapper, &self.atoms[i])), escrow);
            assert!(escrow >= supply);
        }
    }
}

#[test]
fn invalid_masks_and_setup_lifecycle() {
    let mut svm = sors_tests::svm();
    let two = Market::new(&mut svm, 2);
    for mask in 0..=4 {
        two.reject(&mut svm, &[two.initialize(mask)], 0, SorsError::InvalidMask);
    }
    let market = Market::funded(&mut svm, 3);
    let mask = 0b101;
    market.reject(
        &mut svm,
        &[market.initialize(mask)],
        0,
        SorsError::InvalidStatus,
    );
    market.open(&mut svm);
    market.split_initial(&mut svm);
    for mask in [0, 1, 7, 9, u16::MAX] {
        market.reject(
            &mut svm,
            &[market.initialize(mask)],
            0,
            SorsError::InvalidMask,
        );
    }
    market.success(&mut svm, market.initialize(mask));
    let (wrapper, wrapper_mint) = market.keys(mask);
    create_ata(&mut svm, &market.payer, market.user(), wrapper_mint);
    market.reject(
        &mut svm,
        &[market.convert(mask, 1, true)],
        0,
        SorsError::WrapperInactive,
    );
    market.reject(
        &mut svm,
        &[market.escrow(mask, 1)],
        0,
        SorsError::InvalidIndex,
    );
    market.reject(
        &mut svm,
        &[market.activate(mask)],
        0,
        SorsError::NotInitialized,
    );
    warp_timestamp(&mut svm, EXPIRY);
    market.reject(&mut svm, &[market.initialize(0b110)], 0, SorsError::Expired);
    market.reject(&mut svm, &[market.escrow(mask, 0)], 0, SorsError::Expired);
    warp_timestamp(&mut svm, EXPIRY - 1);
    create_ata(&mut svm, &market.payer, wrapper, market.atoms[0]);
    market.success(&mut svm, market.escrow(mask, 0));
    market.reject(
        &mut svm,
        &[market.escrow(mask, 0)],
        0,
        SorsError::AlreadyInitialized,
    );
    market.success(&mut svm, market.escrow(mask, 2));
    warp_timestamp(&mut svm, EXPIRY);
    market.reject(&mut svm, &[market.activate(mask)], 0, SorsError::Expired);
    warp_timestamp(&mut svm, EXPIRY - 1);
    market.success(&mut svm, market.activate(mask));
    market.reject(
        &mut svm,
        &[market.activate(mask)],
        0,
        SorsError::AlreadyInitialized,
    );
    market.assert_balances(&svm, mask, 0, &[(100, 0); 2]);
}

#[test]
fn exact_balances_for_three_and_eight_atoms() {
    for (n, mask) in [(3, 0b011), (3, 0b101), (3, 0b110), (8, 0b1111_1101)] {
        let mut svm = sors_tests::svm();
        let market = Market::new(&mut svm, n);
        market.setup(&mut svm, mask);
        let count = mask.count_ones() as usize;
        market.assert_balances(&svm, mask, 0, &vec![(100, 0); count]);
        market.success(&mut svm, market.convert(mask, 40, true));
        market.assert_balances(&svm, mask, 40, &vec![(60, 40); count]);
        market.success(&mut svm, market.convert(mask, 17, false));
        market.assert_balances(&svm, mask, 23, &vec![(77, 23); count]);
        market.success(&mut svm, market.convert(mask, 23, false));
        market.assert_balances(&svm, mask, 0, &vec![(100, 0); count]);
    }
}

#[test]
fn funded_split_and_buy_then_wrap_and_unwrap() {
    let mut svm = sors_tests::svm();
    let market = Market::new(&mut svm, 4);
    let mask = 0b0101;
    let collateral = ata_address(&market.user(), &test_mint_address());
    market.setup(&mut svm, mask);
    market.assert_balances(&svm, mask, 0, &[(100, 0); 2]);
    assert_eq!(balance(&svm, collateral), 999_900);
    assert_eq!(balance(&svm, market.addrs.vault), 1_000_100);

    let buy = market.trade(
        mask,
        instruction::Buy {
            mask,
            amount: 250_000,
            max_payment: 157_813,
        },
    );
    market.success(&mut svm, buy);
    let assert_accounting = |svm: &LiteSVM| {
        let group = market.group_state(svm);
        assert_eq!(group.q, [250_000, 0, 250_000, 0, 0, 0, 0, 0]);
        assert_eq!(group.l, [250_100, 100, 250_100, 100, 0, 0, 0, 0]);
        assert_eq!(balance(svm, collateral), 842_087);
        assert_eq!(balance(svm, market.addrs.vault), 1_157_913);
        for (i, mint) in market.atoms.iter().enumerate() {
            assert_eq!(read_mint(svm, *mint).supply, group.l[i]);
            if mask & (1 << i) == 0 {
                assert_eq!(balance(svm, ata_address(&market.user(), mint)), INITIAL);
            }
        }
    };
    assert_accounting(&svm);
    market.assert_wrapper_balances(&svm, mask, 0, &[(250_100, 0); 2]);

    market.success(&mut svm, market.convert(mask, 200_000, true));
    assert_accounting(&svm);
    market.assert_wrapper_balances(&svm, mask, 200_000, &[(50_100, 200_000); 2]);

    market.success(&mut svm, market.convert(mask, 200_000, false));
    assert_accounting(&svm);
    market.assert_wrapper_balances(&svm, mask, 0, &[(250_100, 0); 2]);
}

#[test]
fn malformed_remaining_accounts_and_substitutions_roll_back() {
    let mut svm = sors_tests::svm();
    let market = Market::new(&mut svm, 3);
    let other_group = Market::new(&mut svm, 3);
    let mask = 0b101;
    let other_mask = 0b011;
    market.setup(&mut svm, other_mask);
    other_group.setup(&mut svm, mask);
    market.success(&mut svm, market.initialize(mask));
    for i in [0, 2] {
        market.success(&mut svm, market.escrow(mask, i));
    }
    let activate = market.activate(mask);
    let mut wrong = activate.clone();
    wrong.accounts.swap(3, 5);
    market.reject(&mut svm, &[wrong], 0, SorsError::InvalidMint);
    let mut wrong = activate.clone();
    wrong.accounts.pop();
    market.reject(&mut svm, &[wrong], 0, SorsError::MalformedAccountList);
    let mut wrong = activate.clone();
    wrong.accounts[6] = wrong.accounts[4].clone();
    market.reject(&mut svm, &[wrong], 0, SorsError::DuplicateAccount);
    market.success(&mut svm, activate);
    let (wrapper, wrapper_mint) = market.keys(mask);
    create_ata(&mut svm, &market.payer, market.user(), wrapper_mint);
    market.success(&mut svm, market.convert(mask, 10, true));

    let alias_signer = Keypair::new();
    let alias = alias_signer.pubkey();
    let mint = market.atoms[0];
    let rent = svm.minimum_balance_for_rent_exemption(TokenAccount::LEN);
    transact(
        &mut svm,
        &market.payer,
        &[&alias_signer],
        &[
            system_instruction::create_account(
                &market.user(),
                &alias,
                rent,
                TokenAccount::LEN as u64,
                &spl_token::ID,
            ),
            token_ix::initialize_account3(&spl_token::ID, &alias, &mint, &wrapper).unwrap(),
        ],
    )
    .unwrap();
    for wrap in [true, false] {
        let valid = market.convert(mask, 5, wrap);
        let first = valid.accounts.len() - 6;
        let first_escrow = first + 2;
        let last_escrow = first + 5;
        let mut wrong = valid.clone();
        wrong.accounts.swap(first, first + 3);
        market.reject(&mut svm, &[wrong], 0, SorsError::InvalidMint);
        let mut wrong = valid.clone();
        wrong.accounts.pop();
        market.reject(&mut svm, &[wrong], 0, SorsError::MalformedAccountList);
        let mut wrong = valid.clone();
        wrong.accounts.push(AccountMeta::new_readonly(alias, false));
        market.reject(&mut svm, &[wrong], 0, SorsError::MalformedAccountList);
        let mut wrong = valid.clone();
        wrong.accounts[last_escrow] = wrong.accounts[first_escrow].clone();
        market.reject(&mut svm, &[wrong], 0, SorsError::DuplicateAccount);
        let mut wrong = valid.clone();
        wrong.accounts[first_escrow] = wrong.accounts[4].clone();
        market.reject(&mut svm, &[wrong], 0, SorsError::DuplicateAccount);
        let mut wrong = valid.clone();
        wrong.accounts[first_escrow].is_writable = false;
        market.reject(&mut svm, &[wrong], 0, SorsError::InvalidAccount);
        for escrow in [
            alias,
            ata_address(&market.keys(other_mask).0, &mint),
            ata_address(&other_group.keys(mask).0, &other_group.atoms[0]),
        ] {
            let mut wrong = valid.clone();
            wrong.accounts[first_escrow].pubkey = escrow;
            market.reject(&mut svm, &[wrong], 0, SorsError::InvalidAccount);
        }
    }
    market.assert_balances(&svm, mask, 10, &[(90, 10); 2]);
}

#[test]
fn amount_bounds_and_transaction_rollback() {
    let mut svm = sors_tests::svm();
    let market = Market::new(&mut svm, 3);
    let mask = 0b101;
    market.setup(&mut svm, mask);
    for wrap in [true, false] {
        for amount in [0, MAX_QUANTITY + 1] {
            market.reject(
                &mut svm,
                &[market.convert(mask, amount, wrap)],
                0,
                SorsError::InvalidAmount,
            );
        }
    }
    market.reject(
        &mut svm,
        &[
            market.convert(mask, 40, true),
            market.convert(mask, 61, true),
        ],
        1,
        SorsError::InsufficientBalance,
    );
    market.assert_balances(&svm, mask, 0, &[(100, 0); 2]);
}

#[test]
fn donations_and_direct_burn_do_not_release_surplus_after_expiry() {
    let mut svm = sors_tests::svm();
    let market = Market::new(&mut svm, 3);
    let mask = 0b101;
    market.setup(&mut svm, mask);
    let (wrapper, wrapper_mint) = market.keys(mask);
    let user = market.user();
    market.success(&mut svm, market.convert(mask, 40, true));
    let mint = market.atoms[0];
    market.success(
        &mut svm,
        token_ix::transfer_checked(
            &spl_token::ID,
            &ata_address(&user, &mint),
            &mint,
            &ata_address(&wrapper, &mint),
            &user,
            &[],
            11,
            TOKEN_DECIMALS,
        )
        .unwrap(),
    );
    market.success(
        &mut svm,
        token_ix::burn(
            &spl_token::ID,
            &ata_address(&user, &wrapper_mint),
            &wrapper_mint,
            &user,
            &[],
            5,
        )
        .unwrap(),
    );
    market.assert_balances(&svm, mask, 35, &[(49, 51), (60, 40)]);
    warp_timestamp(&mut svm, EXPIRY);
    market.reject(
        &mut svm,
        &[market.convert(mask, 1, true)],
        0,
        SorsError::Expired,
    );
    market.reject(
        &mut svm,
        &[market.convert(mask, 36, false)],
        0,
        SorsError::InsufficientBalance,
    );
    market.success(&mut svm, market.convert(mask, 10, false));
    market.assert_balances(&svm, mask, 25, &[(59, 41), (70, 30)]);

    market.success(&mut svm, market.convert(mask, 10, false));
    market.assert_balances(&svm, mask, 15, &[(69, 31), (80, 20)]);
    market.success(&mut svm, market.convert(mask, 15, false));
    market.assert_balances(&svm, mask, 0, &[(84, 16), (95, 5)]);
    market.reject(
        &mut svm,
        &[market.convert(mask, 1, false)],
        0,
        SorsError::InsufficientBalance,
    );
}
