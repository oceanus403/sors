//! settlement instruction tests (LiteSVM).

use anchor_lang::prelude::*;
use anchor_lang::solana_program::{
    instruction::{error::InstructionError, AccountMeta, Instruction},
    program_pack::Pack,
    system_program,
};
use anchor_lang::{AccountSerialize, InstructionData};
use anchor_spl::associated_token::ID as ATA_PROGRAM;
use anchor_spl::token::spl_token;
use litesvm::{types::FailedTransactionMetadata, LiteSVM};
use serde_json::Value;
use sha2::{Digest, Sha256};
use solana_account::Account as SvmAccount;
use solana_signer::Signer;
use solana_transaction_error::TransactionError;
use sors::{
    accounts,
    constants::*,
    errors::SorsError,
    instruction,
    state::{Group, GroupStatus},
    validation::ata_address,
};
use sors_tests::{
    cancel_group_ix, config_address, create_ata, create_funded_group, faucet_ix, funded_signer,
    initialize_atom_ix, initialize_config_ix, initialize_group_ix, lp_deposit_ix, open_group_ix,
    sors_instruction, test_mint_address, transact, warp_timestamp, GroupAddresses, Keypair,
};
use spl_token::state::{Account as TokenAccount, Mint};

const B: u64 = 1_000_002;
const RESERVE: u64 = 333_334;
const BUY_COST: u64 = 666_668;
const SETS: u64 = 6;
const WINNING: u64 = B + SETS;
const EXPIRY: i64 = 2_000_000_000;

#[derive(Clone)]
struct Scenario {
    name: String,
    group: Pubkey,
    leaf_index: u32,
    expiry: i64,
    price: u64,
    nonce: [u8; 32],
    depth: u8,
    root: [u8; 32],
    siblings: Vec<[u8; 32]>,
}

fn parse_hash(value: &Value) -> [u8; 32] {
    let hex = value.as_str().unwrap();
    assert_eq!(hex.len(), 64);
    std::array::from_fn(|i| u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap())
}

fn scenarios(json: &str) -> Vec<Scenario> {
    let doc: Value = serde_json::from_str(json).unwrap();
    assert_eq!(doc["version"], 1);
    doc["cases"]
        .as_array()
        .unwrap()
        .iter()
        .map(|case| Scenario {
            name: case["name"].as_str().unwrap().to_owned(),
            group: case["group"].as_str().unwrap().parse().unwrap(),
            leaf_index: case["leaf_index"].as_u64().unwrap().try_into().unwrap(),
            expiry: case["expiry"].as_str().unwrap().parse().unwrap(),
            price: case["price"].as_str().unwrap().parse().unwrap(),
            nonce: parse_hash(&case["nonce"]),
            depth: case["depth"].as_u64().unwrap().try_into().unwrap(),
            root: parse_hash(&case["root"]),
            siblings: case["siblings"]
                .as_array()
                .unwrap()
                .iter()
                .map(parse_hash)
                .collect(),
        })
        .collect()
}

type Hash = [u8; 32];

fn hash(parts: &[&[u8]]) -> Hash {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update(part);
    }
    hasher.finalize().into()
}

fn hash_leaf(group: Pubkey, expiry: i64, index: u32, price: u64, nonce: &Hash) -> Hash {
    hash(&[
        SCENARIO_LEAF_DOMAIN,
        group.as_ref(),
        &index.to_le_bytes(),
        &expiry.to_le_bytes(),
        &price.to_le_bytes(),
        nonce,
    ])
}

fn hash_parent(left: &Hash, right: &Hash) -> Hash {
    hash(&[SCENARIO_NODE_DOMAIN, left, right])
}

#[derive(Clone, Copy)]
struct LeafRules {
    canonical_index: u32,
    canonical_price: u64,
}

impl LeafRules {
    fn observation(self, index: u32) -> (u64, Hash) {
        let price = if index == self.canonical_index {
            self.canonical_price
        } else {
            index.into()
        };
        (price, hash(&[&index.to_le_bytes()]))
    }

    fn tree(self, group: Pubkey, expiry: i64, depth: u8) -> Vec<Vec<Hash>> {
        let leaves: Vec<Hash> = (0..(1 << depth))
            .map(|index| {
                let (price, nonce) = self.observation(index);
                hash_leaf(group, expiry, index, price, &nonce)
            })
            .collect();
        let mut levels = vec![leaves];
        for _ in 0..depth {
            levels.push(
                levels
                    .last()
                    .unwrap()
                    .chunks_exact(2)
                    .map(|pair| hash_parent(&pair[0], &pair[1]))
                    .collect(),
            );
        }
        levels
    }
}

impl Scenario {
    fn rebind(&self, group: Pubkey, levels: &[Vec<Hash>]) -> Self {
        let siblings = levels[..usize::from(self.depth)]
            .iter()
            .enumerate()
            .map(|(height, level)| level[((self.leaf_index as usize) >> height) ^ 1])
            .collect();
        Self {
            group,
            root: levels.last().unwrap()[0],
            siblings,
            ..self.clone()
        }
    }

    fn computed_root(&self) -> Hash {
        let leaf = hash_leaf(
            self.group,
            self.expiry,
            self.leaf_index,
            self.price,
            &self.nonce,
        );
        self.siblings
            .iter()
            .enumerate()
            .fold(leaf, |node, (height, sibling)| {
                if self.leaf_index & (1 << height) == 0 {
                    hash_parent(&node, sibling)
                } else {
                    hash_parent(sibling, &node)
                }
            })
    }

    fn group_args(&self, group_id: u64) -> instruction::InitializeGroup {
        instruction::InitializeGroup {
            group_id,
            asset_label: "X".to_owned(),
            expiry: self.expiry,
            strikes: vec![100, 200],
            b: B,
            fee_bps: 0,
            root: self.root,
            depth: self.depth,
            leaf_index: self.leaf_index,
        }
    }
}

fn depth_one(group: Pubkey) -> Scenario {
    let proof = scenarios(include_str!("../fixtures/scenarios/depth-1.json")).remove(0);
    let rules = LeafRules {
        canonical_index: proof.leaf_index,
        canonical_price: proof.price,
    };
    proof.rebind(group, &rules.tree(group, proof.expiry, proof.depth))
}

fn install(svm: &mut LiteSVM, key: Pubkey, owner: Pubkey, data: Vec<u8>) {
    svm.set_account(
        key,
        SvmAccount {
            lamports: svm.minimum_balance_for_rent_exemption(data.len()),
            data,
            owner,
            ..SvmAccount::default()
        },
    )
    .unwrap();
}

fn install_state(svm: &mut LiteSVM, key: Pubkey, state: &impl AccountSerialize, size: usize) {
    let mut data = Vec::new();
    state.try_serialize(&mut data).unwrap();
    data.resize(size + 8, 0);
    install(svm, key, sors::ID, data);
}

fn install_token<T: Pack>(svm: &mut LiteSVM, key: Pubkey, state: T) {
    let mut data = vec![0; T::LEN];
    Pack::pack(state, &mut data).unwrap();
    install(svm, key, spl_token::ID, data);
}

struct Market {
    svm: LiteSVM,
    user: Keypair,
    proof: Scenario,
    config: Pubkey,
    group: Pubkey,
    vault: Pubkey,
    cash_mint: Pubkey,
    cash: Pubkey,
    lp: Pubkey,
    shares: Pubkey,
    atoms: [Pubkey; 3],
    claims: [Pubkey; 3],
}

impl Market {
    fn standard(status: GroupStatus, equity: u64) -> Self {
        let creator = Keypair::new();
        let group = GroupAddresses::new(creator.pubkey(), 0).group;
        Self::new(&creator, depth_one(group), status, equity)
    }

    fn new(creator: &Keypair, proof: Scenario, status: GroupStatus, equity: u64) -> Self {
        let mut svm = sors_tests::svm();
        let user = funded_signer(&mut svm);
        let owner = user.pubkey();
        svm.airdrop(&creator.pubkey(), 10_000_000_000).unwrap();
        let addrs = GroupAddresses::new(creator.pubkey(), 0);
        assert_eq!(addrs.group, proof.group);
        warp_timestamp(&mut svm, proof.expiry - 1);
        transact(
            &mut svm,
            creator,
            &[],
            &[initialize_config_ix(creator.pubkey())],
        )
        .unwrap();
        transact(
            &mut svm,
            creator,
            &[],
            &[initialize_group_ix(creator.pubkey(), proof.group_args(0))],
        )
        .unwrap();
        let atoms = std::array::from_fn(|i| addrs.atom_mint(i as u8));
        for i in 0..3 {
            transact(
                &mut svm,
                creator,
                &[],
                &[initialize_atom_ix(creator.pubkey(), addrs, i)],
            )
            .unwrap();
        }
        let cash_mint = test_mint_address();
        let cash = create_ata(&mut svm, &user, owner, cash_mint);
        let shares = create_ata(&mut svm, &user, owner, addrs.lp_mint);
        let claims = atoms.map(|mint| create_ata(&mut svm, &user, owner, mint));
        let canceled = status == GroupStatus::Canceled;
        // With three atoms and b divisible by three, buying b of atom 0 spends
        // exactly b - RESERVE. After a split, V - W is precisely the extra funding.
        let deposit = if canceled { 4 } else { RESERVE + equity };
        let trading_cash = if canceled { 0 } else { SETS + BUY_COST };
        transact(
            &mut svm,
            &user,
            &[],
            &[
                faucet_ix(owner, deposit + trading_cash + 10),
                lp_deposit_ix(owner, addrs, deposit),
            ],
        )
        .unwrap();
        let mut market = Self {
            svm,
            user,
            proof,
            config: config_address(),
            group: addrs.group,
            vault: addrs.vault,
            cash_mint,
            cash,
            lp: addrs.lp_mint,
            shares,
            atoms,
            claims,
        };
        if canceled {
            transact(
                &mut market.svm,
                creator,
                &[],
                &[cancel_group_ix(creator.pubkey(), addrs.group)],
            )
            .unwrap();
        } else {
            transact(
                &mut market.svm,
                creator,
                &[],
                &[open_group_ix(creator.pubkey(), addrs)],
            )
            .unwrap();
            market.ok(market.trade(0b111, instruction::Split { amount: SETS }));
            market.ok(market.trade(
                0b001,
                instruction::Buy {
                    mask: 1,
                    amount: B,
                    max_payment: BUY_COST,
                },
            ));
            market.ok(market.burn(market.shares, market.lp, deposit - 4));
        }
        market.time(market.proof.expiry);
        if status == GroupStatus::Resolved {
            market.ok(market.freeze());
            market.ok(market.resolve(&market.proof, 0));
        }
        assert_eq!(market.state().status, status);
        market
    }

    fn time(&mut self, timestamp: i64) {
        warp_timestamp(&mut self.svm, timestamp);
    }

    fn state(&self) -> Group {
        Group::try_deserialize(&mut self.svm.get_account(&self.group).unwrap().data.as_slice())
            .unwrap()
    }

    fn update_state(&mut self, update: impl FnOnce(&mut Group)) {
        let mut state = self.state();
        update(&mut state);
        install_state(&mut self.svm, self.group, &state, Group::INIT_SPACE);
    }

    fn tokens(&self, key: Pubkey) -> TokenAccount {
        TokenAccount::unpack(&self.svm.get_account(&key).unwrap().data).unwrap()
    }

    fn mint(&self, key: Pubkey) -> Mint {
        Mint::unpack(&self.svm.get_account(&key).unwrap().data).unwrap()
    }

    fn balances(&self) -> [u64; 6] {
        [
            self.tokens(self.vault).amount,
            self.tokens(self.cash).amount,
            self.mint(self.atoms[0]).supply,
            self.tokens(self.claims[0]).amount,
            self.mint(self.lp).supply,
            self.tokens(self.shares).amount,
        ]
    }

    fn snapshot(&self) -> Vec<SvmAccount> {
        [
            self.config,
            self.group,
            self.vault,
            self.cash_mint,
            self.cash,
            self.lp,
            self.shares,
        ]
        .into_iter()
        .chain(self.atoms)
        .chain(self.claims)
        .map(|key| self.svm.get_account(&key).unwrap())
        .collect()
    }

    fn trade(&self, mask: u8, data: impl InstructionData) -> Instruction {
        let mut ix = sors_instruction(
            accounts::Trade {
                user: self.user.pubkey(),
                config: self.config,
                group: self.group,
                vault: self.vault,
                user_collateral: self.cash,
                token_program: spl_token::ID,
            },
            data,
        );
        for (index, (mint, claim)) in self.atoms.into_iter().zip(self.claims).enumerate() {
            if mask & (1 << index) != 0 {
                ix.accounts.extend([
                    AccountMeta::new(mint, false),
                    AccountMeta::new(claim, false),
                ]);
            }
        }
        ix
    }

    fn burn(&self, account: Pubkey, mint: Pubkey, amount: u64) -> Instruction {
        spl_token::instruction::burn(
            &spl_token::ID,
            &account,
            &mint,
            &self.user.pubkey(),
            &[],
            amount,
        )
        .unwrap()
    }

    fn freeze(&self) -> Instruction {
        sors_instruction(
            accounts::FreezeGroup {
                signer: self.user.pubkey(),
                group: self.group,
            },
            instruction::Freeze {},
        )
    }

    fn resolve(&self, proof: &Scenario, atom: usize) -> Instruction {
        sors_instruction(
            accounts::Resolve {
                signer: self.user.pubkey(),
                config: self.config,
                group: self.group,
                vault: self.vault,
                winning_mint: self.atoms[atom],
            },
            instruction::Resolve {
                price: proof.price,
                nonce: proof.nonce,
                siblings: proof.siblings.clone(),
            },
        )
    }

    fn redeem(&self, atom: usize, amount: u64) -> Instruction {
        sors_instruction(
            accounts::Redeem {
                user: self.user.pubkey(),
                config: self.config,
                group: self.group,
                vault: self.vault,
                winning_mint: self.atoms[atom],
                user_claim: self.claims[atom],
                user_collateral: self.cash,
                token_program: spl_token::ID,
            },
            instruction::Redeem { amount },
        )
    }

    fn exit(&self, winning_mint: Option<Pubkey>, shares: u64, min_receipt: u64) -> Instruction {
        sors_instruction(
            accounts::LpExit {
                user: self.user.pubkey(),
                config: self.config,
                group: self.group,
                vault: self.vault,
                lp_mint: self.lp,
                user_lp: self.shares,
                user_collateral: self.cash,
                winning_mint,
                token_program: spl_token::ID,
            },
            instruction::LpExit {
                shares,
                min_receipt,
            },
        )
    }

    fn send(
        &mut self,
        ixs: &[Instruction],
    ) -> std::result::Result<(), Box<FailedTransactionMetadata>> {
        transact(&mut self.svm, &self.user, &[], ixs).map(|_| ())
    }

    fn ok(&mut self, ix: Instruction) {
        self.send(&[ix]).unwrap();
    }

    fn reject(&mut self, ix: Instruction, error: SorsError) {
        self.reject_transaction(&[ix], 0, u32::from(error));
    }

    fn reject_transaction(&mut self, ixs: &[Instruction], index: u8, code: u32) {
        let before = self.snapshot();
        let failure = self.send(ixs).unwrap_err();
        assert_eq!(
            failure.err,
            TransactionError::InstructionError(index, InstructionError::Custom(code)),
            "{:?}",
            failure.meta.logs,
        );
        assert_eq!(self.snapshot(), before);
    }
}

#[test]
fn freeze_and_resolve_enforce_expiry_and_single_transition() {
    let mut m = Market::standard(GroupStatus::Open, 13);
    let proof = m.proof.clone();
    m.time(proof.expiry - 1);
    m.reject(m.freeze(), SorsError::NotExpired);
    m.reject(m.resolve(&proof, 0), SorsError::NotExpired);
    m.reject(m.exit(Some(m.atoms[0]), 1, 0), SorsError::InvalidStatus);
    m.time(proof.expiry);
    m.reject(
        m.trade(0b111, instruction::Split { amount: 1 }),
        SorsError::Expired,
    );
    m.ok(m.freeze());
    assert_eq!(m.state().status, GroupStatus::Frozen);
    m.reject(m.freeze(), SorsError::InvalidStatus);
    m.reject(m.exit(Some(m.atoms[0]), 1, 0), SorsError::InvalidStatus);
    m.ok(m.resolve(&proof, 0));
    assert_eq!(m.state().status, GroupStatus::Resolved);
    assert_eq!(m.state().winner, Some(0));
    assert_eq!(m.state().terminal_price, Some(100));
    m.reject(m.resolve(&proof, 0), SorsError::AlreadyResolved);
    assert_eq!(m.balances(), [WINNING + 13, 10, WINNING, WINNING, 4, 4]);
}

#[test]
fn expanded_python_vectors_resolve_strike_equality_and_zero_price() {
    for (json, winners) in [
        (include_str!("../fixtures/scenarios/depth-0.json"), &[0][..]),
        (
            include_str!("../fixtures/scenarios/depth-1.json"),
            &[0, 1][..],
        ),
    ] {
        let proofs = scenarios(json);
        assert_eq!(proofs.len(), winners.len());
        for (proof, &winner) in proofs.iter().zip(winners) {
            assert_eq!(proof.computed_root(), proof.root);
            let creator = Keypair::new();
            let group = GroupAddresses::new(creator.pubkey(), 0).group;
            let rules = LeafRules {
                canonical_index: proof.leaf_index,
                canonical_price: proof.price,
            };
            let bound = proof.rebind(group, &rules.tree(group, proof.expiry, proof.depth));
            assert_resolves(&creator, bound, winner);
        }
    }
}

fn assert_resolves(creator: &Keypair, proof: Scenario, winner: usize) {
    let mut m = Market::new(creator, proof, GroupStatus::Open, 13);
    m.send(&[m.resolve(&m.proof, winner)])
        .unwrap_or_else(|failure| panic!("{}: {failure:?}", m.proof.name));
    assert_eq!(m.state().status, GroupStatus::Resolved);
    assert_eq!(m.state().winner, Some(winner as u8));
    assert_eq!(m.state().terminal_price, Some(m.proof.price));
    assert_eq!(m.balances(), [WINNING + 13, 10, WINNING, WINNING, 4, 4]);
}

#[test]
fn compact_depth_16_rebuilds_the_root_and_resolves_every_proof() {
    let fixture: Value =
        serde_json::from_str(include_str!("../fixtures/scenarios/depth-16.json")).unwrap();
    assert_eq!(fixture["version"], 1);
    assert_eq!(fixture["depth"], 16);
    let group: Pubkey = fixture["group"].as_str().unwrap().parse().unwrap();
    let expiry: i64 = fixture["expiry"].as_str().unwrap().parse().unwrap();
    let root = parse_hash(&fixture["root"]);
    let derivation = &fixture["leaf_derivation"];
    assert_eq!(derivation["price"], "index_except_canonical");
    assert_eq!(derivation["nonce"], "sha256_index_le_u32");
    let canonical_index = u32::try_from(derivation["canonical_index"].as_u64().unwrap()).unwrap();
    assert_eq!(canonical_index, 42390);
    let canonical_price: u64 = derivation["canonical_price"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(canonical_price, u64::MAX);
    let rules = LeafRules {
        canonical_index,
        canonical_price,
    };
    let levels = rules.tree(group, expiry, 16);
    assert_eq!(levels.last().unwrap().as_slice(), [root]);
    let creator = Keypair::new();
    let signed_group = GroupAddresses::new(creator.pubkey(), 0).group;
    let signed_levels = rules.tree(signed_group, expiry, 16);

    let proofs = fixture["proofs"].as_array().unwrap();
    let expected = [
        (0, 0),
        (1, 0),
        (32767, 2),
        (32768, 2),
        (canonical_index, 2),
        (65535, 2),
    ];
    assert_eq!(proofs.len(), expected.len());
    for (proof, (leaf_index, winner)) in proofs.iter().zip(expected) {
        assert_eq!(proof["leaf_index"], leaf_index);
        let siblings: Vec<_> = proof["siblings"]
            .as_array()
            .unwrap()
            .iter()
            .map(parse_hash)
            .collect();
        assert_eq!(siblings.len(), 16);
        let (price, nonce) = rules.observation(leaf_index);
        let vector = Scenario {
            name: format!("depth_16_index_{leaf_index}"),
            group,
            leaf_index,
            expiry,
            price,
            nonce,
            depth: 16,
            root,
            siblings,
        };
        assert_eq!(vector.computed_root(), root);
        assert_eq!(vector.rebind(group, &levels).siblings, vector.siblings);
        assert_resolves(
            &creator,
            vector.rebind(signed_group, &signed_levels),
            winner,
        );
    }
}

#[test]
fn python_negative_vectors_and_malformed_commitments_roll_back() {
    for vector in scenarios(include_str!("../fixtures/scenarios/invalid.json")) {
        assert!(
            vector.siblings.len() != usize::from(vector.depth)
                || vector.computed_root() != vector.root,
            "{}",
            vector.name
        );
        let creator = Keypair::new();
        let group = GroupAddresses::new(creator.pubkey(), 0).group;
        let rules = LeafRules {
            canonical_index: 1,
            canonical_price: 100,
        };
        let (price, nonce) = rules.observation(1);
        let base = Scenario {
            leaf_index: 1,
            expiry: EXPIRY,
            price,
            nonce,
            ..vector.clone()
        };
        let mut commitment = base.rebind(group, &rules.tree(group, EXPIRY, base.depth));
        let mut submitted = commitment.clone();
        match vector.name.as_str() {
            "invalid_root" => commitment.root[0] ^= 1,
            "invalid_sibling" => submitted.siblings[0] = vector.siblings[0],
            "invalid_order" => submitted.siblings.reverse(),
            "invalid_missing_sibling" => {
                submitted.siblings.pop();
            }
            "invalid_extra_sibling" => submitted.siblings.push(*vector.siblings.last().unwrap()),
            "invalid_leaf_index" => commitment.leaf_index = vector.leaf_index,
            "invalid_price" => submitted.price = vector.price,
            "invalid_nonce" => submitted.nonce = vector.nonce,
            "invalid_expiry" => commitment.expiry = vector.expiry,
            name => panic!("unknown invalid vector {name}"),
        }
        let mut m = Market::new(&creator, commitment, GroupStatus::Open, 13);
        m.reject(m.resolve(&submitted, 0), SorsError::InvalidProof);
    }
    let mut m = Market::standard(GroupStatus::Open, 13);
    let proof = m.proof.clone();
    m.update_state(|state| state.leaf_index = 2);
    m.reject(m.resolve(&proof, 0), SorsError::InvalidCommitment);
    m.update_state(|state| {
        state.leaf_index = 0;
        state.depth = 32;
    });
    m.reject(m.resolve(&proof, 0), SorsError::InvalidCommitment);
}

#[test]
fn resolve_rejects_cross_group_replay_wrong_mint_and_underfunded_winner() {
    let mut m = Market::standard(GroupStatus::Open, 0);
    let proof = m.proof.clone();
    m.reject(m.resolve(&proof, 1), SorsError::InvalidMint);
    let vault = m.vault;
    let original_vault = m.tokens(vault);
    let mut underfunded = original_vault;
    underfunded.amount -= 1;
    install_token(&mut m.svm, vault, underfunded);
    m.reject(m.resolve(&proof, 0), SorsError::SolvencyViolation);
    install_token(&mut m.svm, vault, original_vault);

    m.time(proof.expiry - 1);
    let other_creator = funded_signer(&mut m.svm);
    let other_owner = other_creator.pubkey();
    create_ata(&mut m.svm, &other_creator, other_owner, m.cash_mint);
    transact(
        &mut m.svm,
        &other_creator,
        &[],
        &[faucet_ix(other_owner, RESERVE)],
    )
    .unwrap();
    let other = create_funded_group(&mut m.svm, &other_creator, proof.group_args(1), RESERVE);
    transact(
        &mut m.svm,
        &other_creator,
        &[],
        &[open_group_ix(other_owner, other)],
    )
    .unwrap();
    m.time(proof.expiry);
    let mut replay = m.resolve(&proof, 0);
    replay.accounts[2].pubkey = other.group;
    replay.accounts[3].pubkey = other.vault;
    replay.accounts[4].pubkey = other.atom_mint(0);
    let before = [other.group, other.vault].map(|key| m.svm.get_account(&key).unwrap());
    m.reject(replay, SorsError::InvalidProof);
    assert_eq!(
        [other.group, other.vault].map(|key| m.svm.get_account(&key).unwrap()),
        before
    );
    m.ok(m.resolve(&proof, 0));
}

#[test]
fn redemption_pays_exactly_and_losing_claims_cannot_redeem() {
    let mut m = Market::standard(GroupStatus::Resolved, 13);
    m.reject(m.redeem(1, 2), SorsError::NotWinningOutcome);
    m.reject(m.redeem(0, 0), SorsError::InvalidAmount);
    m.reject(m.redeem(0, MAX_QUANTITY + 1), SorsError::InvalidAmount);
    m.reject(m.redeem(0, WINNING + 1), SorsError::InsufficientBalance);
    m.ok(m.redeem(0, 2));
    assert_eq!(
        m.balances(),
        [WINNING + 11, 12, WINNING - 2, WINNING - 2, 4, 4]
    );
    assert_eq!(&m.state().l[..3], &[WINNING - 2, 6, 6]);
    assert_eq!(m.mint(m.atoms[1]).supply, 6);
    assert_eq!(m.tokens(m.claims[1]).amount, 6);
}

#[test]
fn unwrap_after_resolution_releases_both_atoms_and_winner_redeems() {
    let mut m = Market::standard(GroupStatus::Open, 13);
    let proof = m.proof.clone();
    m.time(proof.expiry - 1);
    let user = m.user.pubkey();
    let mask = 0b011u16;
    let mask_bytes = mask.to_le_bytes();
    let wrapper =
        Pubkey::find_program_address(&[WRAPPER_SEED, m.group.as_ref(), &mask_bytes], &sors::ID).0;
    let wrapper_mint =
        Pubkey::find_program_address(&[WRAP_MINT_SEED, m.group.as_ref(), &mask_bytes], &sors::ID).0;
    let escrows = [0, 1].map(|i| ata_address(&wrapper, &m.atoms[i]));
    m.ok(sors_instruction(
        accounts::InitializeWrapper {
            payer: user,
            group: m.group,
            wrapper,
            wrapper_mint,
            token_program: spl_token::ID,
            system_program: system_program::ID,
        },
        instruction::InitializeWrapper { mask },
    ));
    let mut activate = sors_instruction(
        accounts::ActivateWrapper {
            signer: user,
            group: m.group,
            wrapper,
        },
        instruction::ActivateWrapper {},
    );
    for (i, escrow) in escrows.into_iter().enumerate() {
        m.ok(sors_instruction(
            accounts::InitializeWrapperEscrow {
                payer: user,
                group: m.group,
                wrapper,
                atom_mint: m.atoms[i],
                escrow,
                token_program: spl_token::ID,
                associated_token_program: ATA_PROGRAM,
                system_program: system_program::ID,
            },
            instruction::InitializeWrapperEscrow { index: i as u8 },
        ));
        activate.accounts.extend([
            AccountMeta::new_readonly(m.atoms[i], false),
            AccountMeta::new_readonly(escrow, false),
        ]);
    }
    m.ok(activate);
    let user_wrapper = create_ata(&mut m.svm, &m.user, user, wrapper_mint);
    let convert = |wrapping: bool| {
        let accounts = accounts::WrapClaims {
            user,
            group: m.group,
            wrapper,
            wrapper_mint,
            user_wrapper,
            token_program: spl_token::ID,
        };
        let mut ix = if wrapping {
            sors_instruction(accounts, instruction::Wrap { amount: 4 })
        } else {
            sors_instruction(accounts, instruction::Unwrap { amount: 4 })
        };
        for (i, escrow) in escrows.into_iter().enumerate() {
            ix.accounts.extend([
                AccountMeta::new_readonly(m.atoms[i], false),
                AccountMeta::new(m.claims[i], false),
                AccountMeta::new(escrow, false),
            ]);
        }
        ix
    };
    let wrap = convert(true);
    let unwrap = convert(false);
    let backing = |m: &Market| {
        [
            m.mint(wrapper_mint).supply,
            m.tokens(user_wrapper).amount,
            m.tokens(escrows[0]).amount,
            m.tokens(escrows[1]).amount,
        ]
    };
    assert_eq!(backing(&m), [0, 0, 0, 0]);
    m.ok(wrap);
    m.time(proof.expiry);
    m.ok(m.freeze());
    m.ok(m.resolve(&proof, 0));
    assert_eq!(m.state().status, GroupStatus::Resolved);
    assert_eq!(m.state().winner, Some(0));
    assert_eq!(backing(&m), [4, 4, 4, 4]);
    assert_eq!(m.balances(), [WINNING + 13, 10, WINNING, WINNING - 4, 4, 4]);
    assert_eq!(m.tokens(m.claims[1]).amount, SETS - 4);
    m.ok(m.exit(Some(m.atoms[0]), 4, 13));
    assert_eq!(m.balances(), [WINNING, 23, WINNING, WINNING - 4, 0, 0]);
    let group_before = m.svm.get_account(&m.group).unwrap();
    m.ok(unwrap);
    assert_eq!(m.svm.get_account(&m.group).unwrap(), group_before);
    assert_eq!(backing(&m), [0, 0, 0, 0]);
    assert_eq!(m.balances(), [WINNING, 23, WINNING, WINNING, 0, 0]);
    assert_eq!(m.tokens(m.claims[1]).amount, SETS);
    assert_eq!(m.mint(m.atoms[1]).supply, SETS);
    m.reject(m.redeem(1, 4), SorsError::NotWinningOutcome);
    m.ok(m.redeem(0, 4));
    assert_eq!(
        m.balances(),
        [WINNING - 4, 27, WINNING - 4, WINNING - 4, 0, 0]
    );
}

#[test]
fn lp_exit_order_is_independent_of_redemption_and_final_share_gets_dust() {
    for lp_first in [true, false] {
        let mut m = Market::standard(GroupStatus::Resolved, 13);
        let winner = Some(m.atoms[0]);
        if !lp_first {
            m.ok(m.redeem(0, WINNING));
            assert_eq!(m.balances(), [13, 10 + WINNING, 0, 0, 4, 4]);
        }
        m.ok(m.exit(winner, 3, 9));
        assert_eq!(
            m.balances(),
            if lp_first {
                [WINNING + 4, 19, WINNING, WINNING, 1, 1]
            } else {
                [4, 19 + WINNING, 0, 0, 1, 1]
            }
        );
        m.ok(m.exit(winner, 1, 4));
        assert_eq!(
            m.balances(),
            if lp_first {
                [WINNING, 23, WINNING, WINNING, 0, 0]
            } else {
                [0, 23 + WINNING, 0, 0, 0, 0]
            }
        );
        if lp_first {
            m.ok(m.redeem(0, WINNING));
        }
        assert_eq!(m.balances(), [0, 23 + WINNING, 0, 0, 0, 0]);
    }
}

#[test]
fn lp_exit_validates_winner_slippage_and_zero_receipt_consent() {
    let mut m = Market::standard(GroupStatus::Resolved, 13);
    let winner = Some(m.atoms[0]);
    m.reject(m.exit(None, 1, 0), SorsError::MalformedAccountList);
    m.reject(m.exit(Some(m.atoms[1]), 1, 0), SorsError::InvalidMint);
    m.reject(m.exit(Some(m.lp), 1, 0), SorsError::DuplicateAccount);
    m.reject(m.exit(winner, 1, 4), SorsError::SlippageExceeded);
    m.reject(m.exit(winner, 5, 0), SorsError::InvalidAmount);
    let mut m = Market::standard(GroupStatus::Resolved, 0);
    let winner = Some(m.atoms[0]);
    m.reject(m.exit(winner, 1, 1), SorsError::ZeroPayout);
    m.ok(m.exit(winner, 1, 0));
    assert_eq!(m.balances(), [WINNING, 10, WINNING, WINNING, 3, 3]);
}

#[test]
fn canceled_exit_and_direct_spl_donations_use_live_vault() {
    let mut m = Market::standard(GroupStatus::Canceled, 0);
    m.reject(
        m.exit(Some(m.atoms[0]), 1, 0),
        SorsError::MalformedAccountList,
    );
    m.reject(m.redeem(0, 1), SorsError::InvalidStatus);
    m.ok(spl_token::instruction::transfer(
        &spl_token::ID,
        &m.cash,
        &m.vault,
        &m.user.pubkey(),
        &[],
        3,
    )
    .unwrap());
    assert_eq!(m.balances(), [7, 7, 0, 0, 4, 4]);
    m.ok(m.exit(None, 2, 3));
    assert_eq!(m.balances(), [4, 10, 0, 0, 2, 2]);
    m.ok(m.exit(None, 2, 4));
    assert_eq!(m.balances(), [0, 14, 0, 0, 0, 0]);
}

#[test]
fn external_claim_burn_increases_residual_without_rewriting_liability() {
    let mut m = Market::standard(GroupStatus::Open, 13);
    m.ok(spl_token::instruction::burn(
        &spl_token::ID,
        &m.claims[0],
        &m.atoms[0],
        &m.user.pubkey(),
        &[],
        2,
    )
    .unwrap());
    assert_eq!(
        m.balances(),
        [WINNING + 13, 10, WINNING - 2, WINNING - 2, 4, 4]
    );
    assert_eq!(m.state().l[0], WINNING);
    m.ok(m.resolve(&m.proof, 0));
    m.ok(m.exit(Some(m.atoms[0]), 4, 15));
    assert_eq!(
        m.balances(),
        [WINNING - 2, 25, WINNING - 2, WINNING - 2, 0, 0]
    );
    m.ok(m.redeem(0, WINNING - 2));
    assert_eq!(m.balances(), [0, 23 + WINNING, 0, 0, 0, 0]);
    assert_eq!(m.state().l[0], 2);
}

#[test]
fn external_lp_burn_locks_unclaimed_residual_but_winners_can_redeem() {
    let mut m = Market::standard(GroupStatus::Resolved, 13);
    m.ok(
        spl_token::instruction::burn(&spl_token::ID, &m.shares, &m.lp, &m.user.pubkey(), &[], 4)
            .unwrap(),
    );
    m.reject(m.exit(Some(m.atoms[0]), 1, 0), SorsError::InvalidAmount);
    m.ok(m.redeem(0, WINNING));
    assert_eq!(m.balances(), [13, 10 + WINNING, 0, 0, 0, 0]);
}

#[test]
fn malformed_accounts_and_failed_transactions_leave_state_unchanged() {
    let mut m = Market::standard(GroupStatus::Resolved, 13);
    let mut extra = m.redeem(0, 1);
    extra
        .accounts
        .push(AccountMeta::new_readonly(m.atoms[1], false));
    m.reject(extra, SorsError::MalformedAccountList);
    let mut wrong_program = m.redeem(0, 1);
    wrong_program.accounts[7].pubkey = anchor_lang::system_program::ID;
    m.reject_transaction(
        &[wrong_program],
        0,
        anchor_lang::error::ErrorCode::InvalidProgramId.into(),
    );
    let mut read_only = m.redeem(0, 1);
    read_only.accounts[2].is_writable = false;
    m.reject_transaction(
        &[read_only],
        0,
        anchor_lang::error::ErrorCode::ConstraintMut.into(),
    );
    let mut unsigned = m.redeem(0, 1);
    let creator = m.state().creator;
    unsigned.accounts[0] = AccountMeta::new_readonly(creator, false);
    m.reject_transaction(
        &[unsigned],
        0,
        anchor_lang::error::ErrorCode::AccountNotSigner.into(),
    );

    let good = m.redeem(0, 2);
    let late_failure = m.exit(Some(m.atoms[0]), 1, 4);
    m.reject_transaction(&[good, late_failure], 1, SorsError::SlippageExceeded.into());
}

#[test]
fn canonical_vault_address_does_not_excuse_wrong_token_mint_or_authority() {
    let mut m = Market::standard(GroupStatus::Open, 13);
    let proof = m.proof.clone();
    let mut vault = m.tokens(m.vault);
    vault.mint = m.atoms[1];
    install_token(&mut m.svm, m.vault, vault);
    m.reject(m.resolve(&proof, 0), SorsError::InvalidMint);

    vault.mint = m.cash_mint;
    vault.owner = m.user.pubkey();
    install_token(&mut m.svm, m.vault, vault);
    m.reject_transaction(
        &[m.resolve(&proof, 0)],
        0,
        anchor_lang::error::ErrorCode::ConstraintTokenOwner.into(),
    );
}

#[test]
fn small_residuals_match_the_integer_model_after_every_exit() {
    for equity in 0..=3 {
        for first_burn in 1..=4 {
            let mut m = Market::standard(GroupStatus::Resolved, equity);
            let winner = Some(m.atoms[0]);
            let payout = equity * first_burn / 4;
            m.ok(m.exit(winner, first_burn, payout));
            assert_eq!(
                m.balances(),
                [
                    WINNING + equity - payout,
                    10 + payout,
                    WINNING,
                    WINNING,
                    4 - first_burn,
                    4 - first_burn
                ]
            );
            if first_burn < 4 {
                m.ok(m.exit(winner, 4 - first_burn, equity - payout));
            }
            assert_eq!(m.balances(), [WINNING, 10 + equity, WINNING, WINNING, 0, 0]);
            m.ok(m.redeem(0, WINNING));
            assert_eq!(m.balances(), [0, 10 + WINNING + equity, 0, 0, 0, 0]);
        }
    }
}
