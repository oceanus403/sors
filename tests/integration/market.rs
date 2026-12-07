use anchor_lang::error::ErrorCode;
use anchor_lang::prelude::Pubkey;
use anchor_lang::solana_program::system_program;
use anchor_lang::{AccountDeserialize, InstructionData};
use anchor_spl::associated_token;
use anchor_spl::token::spl_token::{self, error::TokenError};
use litesvm::LiteSVM;
use serde_json::Value;
use sha2::{Digest, Sha256};
use solana_signer::Signer;
use solana_transaction::{AccountMeta, Instruction, InstructionError, TransactionError};
use sors::{accounts, errors::SorsError, instruction, Group, GroupStatus, Wrapper};
use sors_math::{all_mask, maximum_liability, quote_lp_exit, quote_trade, Side};
use sors_tests::*;

pub const B: u64 = 4_000_000;
pub const FEE_BPS: u16 = 20;
pub const CASH: u64 = 100_000_000;
pub const MASK: u16 = 0b0111_1111;
pub const TOKEN: Pubkey = spl_token::ID;

fn hash(parts: &[&[u8]]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    for bytes in parts {
        hasher.update(bytes);
    }
    hasher.finalize().into()
}

pub struct Proof {
    pub expiry: i64,
    pub price: u64,
    pub nonce: [u8; 32],
    pub root: [u8; 32],
    pub sibling: [u8; 32],
}

impl Proof {
    fn from_fixture(group: Pubkey) -> Self {
        let fixtures: Value =
            serde_json::from_str(include_str!("../fixtures/scenarios/depth-1.json")).unwrap();
        let case = &fixtures["cases"][0];
        assert_eq!(case["depth"], 1);
        assert_eq!(case["leaf_index"], 0);
        let expiry: i64 = case["expiry"].as_str().unwrap().parse().unwrap();
        let price: u64 = case["price"].as_str().unwrap().parse().unwrap();
        let decode = |hex: &Value| {
            let hex = hex.as_str().unwrap();
            assert_eq!(hex.len(), 64);
            std::array::from_fn(|i| u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap())
        };
        let nonce = decode(&case["nonce"]);
        let tree = |key: Pubkey| {
            let leaf = |index: u32, price: u64, nonce: &[u8; 32]| {
                hash(&[
                    sors::SCENARIO_LEAF_DOMAIN,
                    key.as_ref(),
                    &index.to_le_bytes(),
                    &expiry.to_le_bytes(),
                    &price.to_le_bytes(),
                    nonce,
                ])
            };
            // Rebuild the complete fixture tree because each leaf commits to the group's PDA.
            let sibling = leaf(1, 1, &hash(&[&1u32.to_le_bytes()]));
            let root = hash(&[
                sors::SCENARIO_NODE_DOMAIN,
                &leaf(0, price, &nonce),
                &sibling,
            ]);
            (root, sibling)
        };
        assert_eq!(
            tree(case["group"].as_str().unwrap().parse().unwrap()),
            (decode(&case["root"]), decode(&case["siblings"][0]))
        );
        let (root, sibling) = tree(group);
        Self {
            expiry,
            price,
            nonce,
            root,
            sibling,
        }
    }
}

pub fn user_with_collateral(svm: &mut LiteSVM, user: &Keypair) {
    create_ata(svm, user, user.pubkey(), test_mint_address());
    ok(svm, user, faucet_ix(user.pubkey(), CASH));
    assert_eq!(
        token_balance(svm, ata(user.pubkey(), test_mint_address())),
        CASH
    );
}

pub fn environment() -> (LiteSVM, Keypair) {
    let mut svm = svm();
    let user = funded_signer(&mut svm);
    ok(&mut svm, &user, initialize_config_ix(user.pubkey()));
    user_with_collateral(&mut svm, &user);
    assert_eq!(read_mint(&svm, test_mint_address()).supply, CASH);
    (svm, user)
}

pub fn ok(svm: &mut LiteSVM, user: &Keypair, ix: Instruction) {
    transact(svm, user, &[], &[ix]).expect("transaction should succeed");
}

pub fn reject(
    svm: &mut LiteSVM,
    payer: &Keypair,
    markets: &[&Market],
    ixs: &[Instruction],
    index: u8,
    code: impl Into<u32>,
) {
    let keys: std::collections::BTreeSet<_> = markets
        .iter()
        .flat_map(|market| market.keys())
        .chain(
            ixs.iter()
                .flat_map(|ix| ix.accounts.iter().map(|meta| meta.pubkey)),
        )
        // The runtime charges the fee payer even if an instruction fails.
        .filter(|&key| key != payer.pubkey())
        .collect();
    let snapshot = |svm: &LiteSVM| {
        keys.iter()
            .map(|key| svm.get_account(key))
            .collect::<Vec<_>>()
    };
    let before = snapshot(svm);
    let failure = transact(svm, payer, &[], ixs).expect_err("transaction should fail");
    assert_eq!(
        failure.err,
        TransactionError::InstructionError(index, InstructionError::Custom(code.into())),
        "{:?}",
        failure.meta.logs
    );
    assert_eq!(
        snapshot(svm),
        before,
        "failed transaction modified accounts"
    );
}

pub struct Market {
    pub user: Pubkey,
    pub addresses: GroupAddresses,
    pub n: usize,
    pub proof: Proof,
}

impl Market {
    pub fn new(user: Pubkey, id: u64, n: usize) -> Self {
        let addresses = GroupAddresses::new(user, id);
        Self {
            user,
            addresses,
            n,
            proof: Proof::from_fixture(addresses.group),
        }
    }

    pub fn initialize(&self, id: u64) -> Instruction {
        initialize_group_ix(
            self.user,
            instruction::InitializeGroup {
                group_id: id,
                asset_label: "TEST".to_owned(),
                expiry: self.proof.expiry,
                strikes: self.strikes(),
                b: B,
                fee_bps: FEE_BPS,
                root: self.proof.root,
                depth: 1,
                leaf_index: 0,
            },
        )
    }

    pub fn strikes(&self) -> Vec<u64> {
        (1..self.n as u64).map(|i| i * 100).collect()
    }

    pub fn cash(&self) -> Pubkey {
        ata(self.user, test_mint_address())
    }

    pub fn mint(&self, index: usize) -> Pubkey {
        self.addresses.atom_mint(index as u8)
    }

    pub fn claim(&self, index: usize) -> Pubkey {
        ata(self.user, self.mint(index))
    }

    pub fn group(&self, svm: &LiteSVM) -> Group {
        let account = svm.get_account(&self.addresses.group).unwrap();
        assert_eq!(account.owner, sors::ID);
        Group::try_deserialize(&mut account.data.as_slice()).unwrap()
    }

    pub fn all(&self) -> u16 {
        all_mask(self.n).unwrap()
    }

    pub fn indices(&self, mask: u16) -> impl Iterator<Item = usize> {
        (0..self.n).filter(move |i| mask & (1 << i) != 0)
    }

    pub fn trade(&self, mask: u16, data: impl InstructionData) -> Instruction {
        let mut ix = sors_instruction(
            accounts::Trade {
                user: self.user,
                config: config_address(),
                group: self.addresses.group,
                vault: self.addresses.vault,
                user_collateral: self.cash(),
                token_program: TOKEN,
            },
            data,
        );
        for i in self.indices(mask) {
            ix.accounts.extend([
                AccountMeta::new(self.mint(i), false),
                AccountMeta::new(self.claim(i), false),
            ]);
        }
        ix
    }

    pub fn wrapper(&self, mask: u16) -> Pubkey {
        Pubkey::find_program_address(
            &[
                sors::WRAPPER_SEED,
                self.addresses.group.as_ref(),
                &mask.to_le_bytes(),
            ],
            &sors::ID,
        )
        .0
    }

    pub fn wrapper_mint(&self, mask: u16) -> Pubkey {
        Pubkey::find_program_address(
            &[
                sors::WRAP_MINT_SEED,
                self.addresses.group.as_ref(),
                &mask.to_le_bytes(),
            ],
            &sors::ID,
        )
        .0
    }

    pub fn escrow(&self, mask: u16, index: usize) -> Pubkey {
        ata(self.wrapper(mask), self.mint(index))
    }

    pub fn initialize_wrapper(&self, mask: u16) -> Instruction {
        sors_instruction(
            accounts::InitializeWrapper {
                payer: self.user,
                group: self.addresses.group,
                wrapper: self.wrapper(mask),
                wrapper_mint: self.wrapper_mint(mask),
                token_program: TOKEN,
                system_program: system_program::ID,
            },
            instruction::InitializeWrapper { mask },
        )
    }

    pub fn initialize_escrow(&self, mask: u16, index: usize) -> Instruction {
        sors_instruction(
            accounts::InitializeWrapperEscrow {
                payer: self.user,
                group: self.addresses.group,
                wrapper: self.wrapper(mask),
                atom_mint: self.mint(index),
                escrow: self.escrow(mask, index),
                token_program: TOKEN,
                associated_token_program: associated_token::ID,
                system_program: system_program::ID,
            },
            instruction::InitializeWrapperEscrow { index: index as u8 },
        )
    }

    pub fn activate(&self, mask: u16) -> Instruction {
        let mut ix = sors_instruction(
            accounts::ActivateWrapper {
                signer: self.user,
                group: self.addresses.group,
                wrapper: self.wrapper(mask),
            },
            instruction::ActivateWrapper {},
        );
        for i in self.indices(mask) {
            ix.accounts.extend([
                AccountMeta::new_readonly(self.mint(i), false),
                AccountMeta::new_readonly(self.escrow(mask, i), false),
            ]);
        }
        ix
    }

    pub fn convert(&self, mask: u16, amount: u64, wrap: bool) -> Instruction {
        let wrapper_mint = self.wrapper_mint(mask);
        let accounts = accounts::WrapClaims {
            user: self.user,
            group: self.addresses.group,
            wrapper: self.wrapper(mask),
            wrapper_mint,
            user_wrapper: ata(self.user, wrapper_mint),
            token_program: TOKEN,
        };
        let mut ix = if wrap {
            sors_instruction(accounts, instruction::Wrap { amount })
        } else {
            sors_instruction(accounts, instruction::Unwrap { amount })
        };
        for i in self.indices(mask) {
            ix.accounts.extend([
                AccountMeta::new_readonly(self.mint(i), false),
                AccountMeta::new(self.claim(i), false),
                AccountMeta::new(self.escrow(mask, i), false),
            ]);
        }
        ix
    }

    pub fn freeze(&self, signer: Pubkey) -> Instruction {
        sors_instruction(
            accounts::FreezeGroup {
                signer,
                group: self.addresses.group,
            },
            instruction::Freeze {},
        )
    }

    pub fn resolve(&self, signer: Pubkey, winner: usize) -> Instruction {
        sors_instruction(
            accounts::Resolve {
                signer,
                config: config_address(),
                group: self.addresses.group,
                vault: self.addresses.vault,
                winning_mint: self.mint(winner),
            },
            instruction::Resolve {
                price: self.proof.price,
                nonce: self.proof.nonce,
                siblings: vec![self.proof.sibling],
            },
        )
    }

    pub fn redeem(&self, index: usize, amount: u64) -> Instruction {
        sors_instruction(
            accounts::Redeem {
                user: self.user,
                config: config_address(),
                group: self.addresses.group,
                vault: self.addresses.vault,
                winning_mint: self.mint(index),
                user_claim: self.claim(index),
                user_collateral: self.cash(),
                token_program: TOKEN,
            },
            instruction::Redeem { amount },
        )
    }

    pub fn exit(&self, winner: Option<usize>, shares: u64, min_receipt: u64) -> Instruction {
        sors_instruction(
            accounts::LpExit {
                user: self.user,
                config: config_address(),
                group: self.addresses.group,
                vault: self.addresses.vault,
                lp_mint: self.addresses.lp_mint,
                user_lp: ata(self.user, self.addresses.lp_mint),
                user_collateral: self.cash(),
                winning_mint: winner.map(|i| self.mint(i)),
                token_program: TOKEN,
            },
            instruction::LpExit {
                shares,
                min_receipt,
            },
        )
    }

    pub fn transfer(&self, source: Pubkey, destination: Pubkey, amount: u64) -> Instruction {
        spl_token::instruction::transfer(&TOKEN, &source, &destination, &self.user, &[], amount)
            .unwrap()
    }

    pub fn burn(&self, source: Pubkey, mint: Pubkey, amount: u64) -> Instruction {
        spl_token::instruction::burn(&TOKEN, &source, &mint, &self.user, &[], amount).unwrap()
    }

    pub fn keys(&self) -> impl Iterator<Item = Pubkey> + '_ {
        [
            config_address(),
            test_mint_address(),
            self.addresses.group,
            self.addresses.vault,
            self.addresses.lp_mint,
            self.cash(),
            ata(self.user, self.addresses.lp_mint),
            self.wrapper(MASK),
            self.wrapper_mint(MASK),
            ata(self.user, self.wrapper_mint(MASK)),
        ]
        .into_iter()
        .chain((0..self.n).flat_map(|i| [self.mint(i), self.claim(i), self.escrow(MASK, i)]))
    }
}

pub struct Ledger {
    total_cash: u64,
    pub cash: u64,
    pub vault: u64,
    pub lp: u64,
    pub q: [i64; 8],
    pub l: [u64; 8],
    pub claims: [u64; 8],
    pub escrow: [u64; 8],
    pub wrapped: u64,
    pub split_net: i64,
    pub status: GroupStatus,
    pub winner: Option<usize>,
    pub active: bool,
}

impl Ledger {
    pub fn new(total_cash: u64) -> Self {
        Self {
            total_cash,
            cash: CASH,
            vault: 0,
            lp: 0,
            q: [0; 8],
            l: [0; 8],
            claims: [0; 8],
            escrow: [0; 8],
            wrapped: 0,
            split_net: 0,
            status: GroupStatus::Funding,
            winner: None,
            active: false,
        }
    }

    pub fn check(&self, svm: &LiteSVM, market: &Market) {
        let group = market.group(svm);
        assert_eq!(group.status, self.status);
        assert_eq!(group.b, B);
        assert_eq!(group.fee_bps, FEE_BPS);
        assert_eq!(group.active_strikes(), market.strikes());
        assert_eq!(group.expiry, market.proof.expiry);
        assert_eq!(group.root, market.proof.root);
        assert_eq!(group.winner.map(usize::from), self.winner);
        assert_eq!(
            group.terminal_price,
            self.winner.map(|_| market.proof.price)
        );
        assert_eq!(group.q, self.q);
        assert_eq!(group.l, self.l);
        assert_eq!(token_balance(svm, market.cash()), self.cash);
        assert_eq!(token_balance(svm, market.addresses.vault), self.vault);
        assert_eq!(self.cash + self.vault, CASH);
        assert_eq!(read_mint(svm, test_mint_address()).supply, self.total_cash);
        assert_eq!(read_mint(svm, market.addresses.lp_mint).supply, self.lp);
        if svm
            .get_account(&ata(market.user, market.addresses.lp_mint))
            .is_some()
        {
            assert_eq!(
                token_balance(svm, ata(market.user, market.addresses.lp_mint)),
                self.lp
            );
        }
        for i in 0..market.n {
            let supply = self.claims[i] + self.escrow[i];
            if group.atom_init_mask & (1 << i) != 0 {
                assert_eq!(read_mint(svm, market.mint(i)).supply, supply);
            }
            if svm.get_account(&market.claim(i)).is_some() {
                assert_eq!(token_balance(svm, market.claim(i)), self.claims[i]);
            }
            if svm.get_account(&market.escrow(MASK, i)).is_some() {
                assert_eq!(token_balance(svm, market.escrow(MASK, i)), self.escrow[i]);
                assert!(self.escrow[i] >= self.wrapped);
            }
            assert!(supply <= self.l[i]);
            if self.winner.is_none() {
                assert_eq!(
                    i64::try_from(self.l[i]).unwrap(),
                    self.q[i] + self.split_net
                );
            }
        }
        if let Some(winner) = self.winner {
            assert!(self.vault >= self.claims[winner] + self.escrow[winner]);
        } else {
            assert!(self.vault >= maximum_liability(&self.l[..market.n]).unwrap());
        }
        if let Some(account) = svm.get_account(&market.wrapper(MASK)) {
            let wrapper = Wrapper::try_deserialize(&mut account.data.as_slice()).unwrap();
            assert_eq!(wrapper.group, market.addresses.group);
            assert_eq!(wrapper.mask, MASK);
            assert_eq!(wrapper.active, self.active);
            assert_eq!(
                read_mint(svm, market.wrapper_mint(MASK)).supply,
                self.wrapped
            );
            let user_wrapper = ata(market.user, market.wrapper_mint(MASK));
            if svm.get_account(&user_wrapper).is_some() {
                assert_eq!(token_balance(svm, user_wrapper), self.wrapped);
            }
        }
    }

    pub fn set(&mut self, market: &Market, amount: u64, split: bool) -> Instruction {
        for i in 0..market.n {
            if split {
                self.l[i] += amount;
                self.claims[i] += amount;
            } else {
                self.l[i] -= amount;
                self.claims[i] -= amount;
            }
        }
        let signed = i64::try_from(amount).unwrap();
        if split {
            self.split_net += signed;
            self.vault += amount;
            self.cash -= amount;
            market.trade(market.all(), instruction::Split { amount })
        } else {
            self.split_net -= signed;
            self.vault -= amount;
            self.cash += amount;
            market.trade(market.all(), instruction::Merge { amount })
        }
    }

    pub fn trade(&mut self, market: &Market, mask: u16, amount: u64, side: Side) -> Instruction {
        let quote = quote_trade(
            &self.q[..market.n],
            &self.l[..market.n],
            B,
            FEE_BPS,
            mask,
            amount,
            side,
        )
        .unwrap();
        self.q = quote.q_next;
        self.l = quote.l_next;
        match side {
            Side::Buy => {
                self.vault += quote.cash;
                self.cash -= quote.cash;
                for i in market.indices(mask) {
                    self.claims[i] += amount;
                }
                market.trade(
                    mask,
                    instruction::Buy {
                        mask,
                        amount,
                        max_payment: quote.cash,
                    },
                )
            }
            Side::Sell => {
                self.vault -= quote.cash;
                self.cash += quote.cash;
                for i in market.indices(mask) {
                    self.claims[i] -= amount;
                }
                market.trade(
                    mask,
                    instruction::Sell {
                        mask,
                        amount,
                        min_receipt: quote.cash,
                    },
                )
            }
        }
    }

    pub fn convert(&mut self, market: &Market, amount: u64, wrap: bool) -> Instruction {
        for i in market.indices(MASK) {
            if wrap {
                self.claims[i] -= amount;
                self.escrow[i] += amount;
            } else {
                self.claims[i] += amount;
                self.escrow[i] -= amount;
            }
        }
        if wrap {
            self.wrapped += amount;
        } else {
            self.wrapped -= amount;
        }
        market.convert(MASK, amount, wrap)
    }

    pub fn redeem(&mut self, market: &Market, amount: u64) -> Instruction {
        let i = self.winner.unwrap();
        self.claims[i] -= amount;
        self.l[i] -= amount;
        self.vault -= amount;
        self.cash += amount;
        market.redeem(i, amount)
    }

    pub fn exit(&mut self, market: &Market, shares: u64) -> Instruction {
        let winner_supply = self.winner.map_or(0, |i| self.claims[i] + self.escrow[i]);
        let payout = quote_lp_exit(self.vault, winner_supply, self.lp, shares).unwrap();
        self.lp -= shares;
        self.vault -= payout;
        self.cash += payout;
        market.exit(self.winner, shares, payout)
    }
}

pub fn init_atoms(svm: &mut LiteSVM, user: &Keypair, market: &Market, model: &Ledger) {
    for i in 0..market.n {
        ok(
            svm,
            user,
            initialize_atom_ix(market.user, market.addresses, i as u8),
        );
        assert_eq!(market.group(svm).atom_init_mask, (1 << (i + 1)) - 1);
        model.check(svm, market);
        assert_eq!(
            create_ata(svm, user, market.user, market.mint(i)),
            market.claim(i)
        );
        model.check(svm, market);
    }
    create_ata(svm, user, market.user, market.addresses.lp_mint);
    model.check(svm, market);
}

pub fn setup_wrapper(svm: &mut LiteSVM, user: &Keypair, market: &Market, model: &mut Ledger) {
    ok(svm, user, market.initialize_wrapper(MASK));
    model.check(svm, market);
    for i in market.indices(MASK) {
        ok(svm, user, market.initialize_escrow(MASK, i));
        model.check(svm, market);
    }
    model.active = true;
    ok(svm, user, market.activate(MASK));
    model.check(svm, market);
    create_ata(svm, user, market.user, market.wrapper_mint(MASK));
    model.check(svm, market);
}

pub fn reject_escrow_transfer(svm: &mut LiteSVM, user: &Keypair, market: &Market) {
    reject(
        svm,
        user,
        &[market],
        &[market.transfer(market.escrow(MASK, 1), market.claim(1), 1)],
        0,
        TokenError::OwnerMismatch as u32,
    );
}

pub const WRONG_PROGRAM: u32 = ErrorCode::InvalidProgramId as u32;
pub const BAD_WRAPPER_MASK: SorsError = SorsError::InvalidMask;
