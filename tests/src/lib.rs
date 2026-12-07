//! Shared LiteSVM harness. Requires `anchor build` to have produced `target/deploy/sors.so`.

use std::collections::BTreeSet;
use std::path::PathBuf;

use anchor_lang::prelude::{Clock, Pubkey};
use anchor_lang::solana_program::{program_pack::Pack, system_program};
use anchor_lang::{InstructionData, ToAccountMetas};
use anchor_spl::associated_token::{get_associated_token_address, spl_associated_token_account};
use anchor_spl::token::{spl_token, ID as TOKEN_PROGRAM};
use litesvm::{
    types::{FailedTransactionMetadata, TransactionMetadata},
    LiteSVM,
};
pub use solana_keypair::Keypair;
use solana_signer::Signer;
use solana_transaction::{Instruction, Transaction};
use sors::{
    accounts, instruction, ATOM_MINT_SEED, CONFIG_SEED, GROUP_SEED, LP_MINT_SEED, TEST_MINT_SEED,
};

pub fn program_so_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../target/deploy/sors.so")
}

/// Fresh LiteSVM instance with the Sors program loaded at its declared ID.
pub fn svm() -> LiteSVM {
    let mut svm = LiteSVM::new();
    let path = program_so_path();
    let bytes = std::fs::read(&path)
        .unwrap_or_else(|e| panic!("missing {} (run `anchor build`): {e}", path.display()));
    svm.add_program(sors::ID, &bytes)
        .expect("load sors program");
    svm
}

pub fn funded_signer(svm: &mut LiteSVM) -> Keypair {
    let signer = Keypair::new();
    svm.airdrop(&signer.pubkey(), 10_000_000_000)
        .expect("airdrop SOL");
    signer
}

pub fn transact(
    svm: &mut LiteSVM,
    payer: &Keypair,
    additional_signers: &[&Keypair],
    instructions: &[Instruction],
) -> Result<TransactionMetadata, Box<FailedTransactionMetadata>> {
    let fee_payer = payer.pubkey();
    let writable: BTreeSet<_> = instructions
        .iter()
        .flat_map(|ix| &ix.accounts)
        .filter(|meta| meta.is_writable && meta.pubkey != fee_payer)
        .map(|meta| meta.pubkey)
        .collect();
    let before: Vec<_> = writable.iter().map(|key| svm.get_account(key)).collect();
    svm.expire_blockhash();
    let signers: Vec<_> = std::iter::once(payer)
        .chain(additional_signers.iter().copied())
        .collect();
    let result = svm.send_transaction(Transaction::new_signed_with_payer(
        instructions,
        Some(&fee_payer),
        &signers,
        svm.latest_blockhash(),
    ));
    if result.is_err() {
        for (key, account) in writable.iter().zip(before) {
            assert_eq!(
                svm.get_account(key),
                account,
                "failed transaction changed {key}"
            );
        }
    }
    result.map_err(Box::new)
}

pub fn warp_timestamp(svm: &mut LiteSVM, unix_timestamp: i64) {
    let mut clock = svm.get_sysvar::<Clock>();
    clock.unix_timestamp = unix_timestamp;
    svm.set_sysvar(&clock);
}

pub fn ata(owner: Pubkey, mint: Pubkey) -> Pubkey {
    get_associated_token_address(&owner, &mint)
}

pub fn create_ata(svm: &mut LiteSVM, payer: &Keypair, owner: Pubkey, mint: Pubkey) -> Pubkey {
    let ix = spl_associated_token_account::instruction::create_associated_token_account_idempotent(
        &payer.pubkey(),
        &owner,
        &mint,
        &TOKEN_PROGRAM,
    );
    transact(svm, payer, &[], &[ix]).expect("create ATA");
    ata(owner, mint)
}

pub fn token_balance(svm: &LiteSVM, address: Pubkey) -> u64 {
    let account = svm.get_account(&address).expect("token account exists");
    assert_eq!(account.owner, TOKEN_PROGRAM);
    spl_token::state::Account::unpack(&account.data)
        .expect("valid token account")
        .amount
}

pub fn read_mint(svm: &LiteSVM, address: Pubkey) -> spl_token::state::Mint {
    let account = svm.get_account(&address).expect("mint exists");
    assert_eq!(account.owner, TOKEN_PROGRAM);
    spl_token::state::Mint::unpack(&account.data).expect("valid mint")
}

pub fn config_address() -> Pubkey {
    Pubkey::find_program_address(&[CONFIG_SEED], &sors::ID).0
}

pub fn test_mint_address() -> Pubkey {
    Pubkey::find_program_address(&[TEST_MINT_SEED], &sors::ID).0
}

#[derive(Clone, Copy, Debug)]
pub struct GroupAddresses {
    pub group: Pubkey,
    pub vault: Pubkey,
    pub lp_mint: Pubkey,
}

impl GroupAddresses {
    pub fn new(creator: Pubkey, group_id: u64) -> Self {
        let group = Pubkey::find_program_address(
            &[GROUP_SEED, creator.as_ref(), &group_id.to_le_bytes()],
            &sors::ID,
        )
        .0;
        let lp_mint = Pubkey::find_program_address(&[LP_MINT_SEED, group.as_ref()], &sors::ID).0;
        Self {
            group,
            vault: ata(group, test_mint_address()),
            lp_mint,
        }
    }

    pub fn atom_mint(self, index: u8) -> Pubkey {
        Pubkey::find_program_address(&[ATOM_MINT_SEED, self.group.as_ref(), &[index]], &sors::ID).0
    }
}

pub fn sors_instruction(accounts: impl ToAccountMetas, data: impl InstructionData) -> Instruction {
    Instruction {
        program_id: sors::ID,
        accounts: accounts.to_account_metas(None),
        data: data.data(),
    }
}

pub fn initialize_config_ix(payer: Pubkey) -> Instruction {
    sors_instruction(
        accounts::InitializeConfig {
            payer,
            config: config_address(),
            test_mint: test_mint_address(),
            token_program: TOKEN_PROGRAM,
            system_program: system_program::ID,
        },
        instruction::InitializeConfig {},
    )
}

pub fn faucet_ix(user: Pubkey, amount: u64) -> Instruction {
    let test_mint = test_mint_address();
    sors_instruction(
        accounts::Faucet {
            user,
            config: config_address(),
            test_mint,
            user_collateral: ata(user, test_mint),
            token_program: TOKEN_PROGRAM,
        },
        instruction::Faucet { amount },
    )
}

pub fn initialize_group_ix(creator: Pubkey, args: instruction::InitializeGroup) -> Instruction {
    let GroupAddresses {
        group,
        vault,
        lp_mint,
    } = GroupAddresses::new(creator, args.group_id);
    sors_instruction(
        accounts::InitializeGroup {
            creator,
            config: config_address(),
            test_mint: test_mint_address(),
            group,
            vault,
            lp_mint,
            token_program: TOKEN_PROGRAM,
            associated_token_program: anchor_spl::associated_token::ID,
            system_program: system_program::ID,
        },
        args,
    )
}

pub fn initialize_atom_ix(creator: Pubkey, addrs: GroupAddresses, index: u8) -> Instruction {
    sors_instruction(
        accounts::InitializeAtom {
            creator,
            group: addrs.group,
            atom_mint: addrs.atom_mint(index),
            token_program: TOKEN_PROGRAM,
            system_program: system_program::ID,
        },
        instruction::InitializeAtom { index },
    )
}

pub fn lp_funding_accounts(user: Pubkey, addrs: GroupAddresses) -> accounts::LpFunding {
    accounts::LpFunding {
        user,
        config: config_address(),
        group: addrs.group,
        vault: addrs.vault,
        lp_mint: addrs.lp_mint,
        user_collateral: ata(user, test_mint_address()),
        user_lp: ata(user, addrs.lp_mint),
        token_program: TOKEN_PROGRAM,
    }
}

pub fn lp_deposit_ix(user: Pubkey, addrs: GroupAddresses, amount: u64) -> Instruction {
    sors_instruction(
        lp_funding_accounts(user, addrs),
        instruction::LpDeposit { amount },
    )
}

pub fn lp_withdraw_funding_ix(
    user: Pubkey,
    addrs: GroupAddresses,
    shares: u64,
    min_receipt: u64,
) -> Instruction {
    sors_instruction(
        lp_funding_accounts(user, addrs),
        instruction::LpWithdrawFunding {
            shares,
            min_receipt,
        },
    )
}

pub fn open_group_ix(creator: Pubkey, addrs: GroupAddresses) -> Instruction {
    sors_instruction(
        accounts::OpenGroup {
            creator,
            config: config_address(),
            group: addrs.group,
            vault: addrs.vault,
            lp_mint: addrs.lp_mint,
        },
        instruction::OpenGroup {},
    )
}

pub fn cancel_group_ix(signer: Pubkey, group: Pubkey) -> Instruction {
    sors_instruction(
        accounts::CancelGroup { signer, group },
        instruction::CancelGroup {},
    )
}

/// Initializes a group and all its atoms, then deposits from the creator's collateral ATA.
/// The caller must initialize config and fund the creator first. The group stays in Funding.
pub fn create_funded_group(
    svm: &mut LiteSVM,
    creator: &Keypair,
    args: instruction::InitializeGroup,
    amount: u64,
) -> GroupAddresses {
    let key = creator.pubkey();
    let addrs = GroupAddresses::new(key, args.group_id);
    let n = u8::try_from(args.strikes.len() + 1).expect("atom count fits in u8");
    transact(svm, creator, &[], &[initialize_group_ix(key, args)]).expect("initialize group");
    for index in 0..n {
        transact(svm, creator, &[], &[initialize_atom_ix(key, addrs, index)])
            .expect("initialize atom");
    }
    create_ata(svm, creator, key, addrs.lp_mint);
    transact(svm, creator, &[], &[lp_deposit_ix(key, addrs, amount)]).expect("deposit funding");
    addrs
}
