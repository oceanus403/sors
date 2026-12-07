use anchor_spl::token::spl_token::error::TokenError;
use litesvm::LiteSVM;
use solana_signer::Signer;
use solana_transaction::Instruction;
use sors::{instruction, GroupStatus, SorsError};
use sors_math::{reserve_bound, Side};
use sors_tests::*;

use crate::market::*;

const DEPTH: u32 = 2;
const AMOUNT: u64 = 12;
const SPL_AMOUNT: u64 = 1;
const EXPIRY: i64 = 2_000_000_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Action {
    Set(bool),
    Trade(u16, Side),
    Convert(bool),
    Freeze,
    Resolve(usize),
    Redeem(usize),
    Exit,
    BurnAtom(usize),
    BurnWrapper,
    DonateVault,
    DonateEscrow,
}

fn alphabet(market: &Market) -> Vec<Action> {
    let mut actions = vec![
        Action::Set(true),
        Action::Set(false),
        Action::Freeze,
        Action::Exit,
        Action::DonateVault,
    ];
    for mask in 1..market.all() {
        actions.extend([
            Action::Trade(mask, Side::Buy),
            Action::Trade(mask, Side::Sell),
        ]);
    }
    for i in 0..market.n {
        actions.extend([Action::Resolve(i), Action::Redeem(i), Action::BurnAtom(i)]);
    }
    if market.n == 3 {
        actions.extend([
            Action::Convert(true),
            Action::Convert(false),
            Action::BurnWrapper,
            Action::DonateEscrow,
        ]);
    }
    actions
}

struct Trace<'a> {
    market: &'a Market,
    owner: &'a Keypair,
    outsider: &'a Keypair,
    settled_atom: usize,
    expired: bool,
    alphabet: Vec<Action>,
}

impl Trace<'_> {
    fn open_status_error(&self, model: &Ledger) -> Option<SorsError> {
        if model.status != GroupStatus::Open {
            Some(SorsError::InvalidStatus)
        } else if self.expired {
            Some(SorsError::Expired)
        } else {
            None
        }
    }

    fn transition(&self, action: Action, model: &mut Ledger) -> (Instruction, Option<u32>) {
        let m = self.market;
        let signer = self.outsider.pubkey();
        let valid = |ix| (ix, None);
        let invalid = |ix, error: SorsError| (ix, Some(error.into()));
        let insufficient = TokenError::InsufficientFunds as u32;
        let lacks_claims = |mask| m.indices(mask).any(|i| model.claims[i] < AMOUNT);
        match action {
            Action::Set(split) => {
                let ix = if split {
                    m.trade(m.all(), instruction::Split { amount: AMOUNT })
                } else {
                    m.trade(m.all(), instruction::Merge { amount: AMOUNT })
                };
                if let Some(error) = self.open_status_error(model) {
                    invalid(ix, error)
                } else if !split && lacks_claims(m.all()) {
                    invalid(ix, SorsError::InsufficientBalance)
                } else {
                    valid(model.set(m, AMOUNT, split))
                }
            }
            Action::Trade(mask, side) => {
                let ix = if side == Side::Buy {
                    m.trade(
                        mask,
                        instruction::Buy {
                            mask,
                            amount: AMOUNT,
                            max_payment: u64::MAX,
                        },
                    )
                } else {
                    m.trade(
                        mask,
                        instruction::Sell {
                            mask,
                            amount: AMOUNT,
                            min_receipt: 1,
                        },
                    )
                };
                if let Some(error) = self.open_status_error(model) {
                    invalid(ix, error)
                } else if side == Side::Sell && lacks_claims(mask) {
                    invalid(ix, SorsError::InsufficientBalance)
                } else {
                    valid(model.trade(m, mask, AMOUNT, side))
                }
            }
            Action::Convert(wrap) => {
                let mask = m.checked_wrapper_mask();
                let ix = m.convert(mask, AMOUNT, wrap);
                if let Some(error) = wrap.then(|| self.open_status_error(model)).flatten() {
                    invalid(ix, error)
                } else if (wrap && lacks_claims(mask)) || (!wrap && model.wrapped < AMOUNT) {
                    invalid(ix, SorsError::InsufficientBalance)
                } else {
                    valid(model.convert(m, AMOUNT, wrap))
                }
            }
            Action::Freeze => {
                let ix = m.freeze(signer);
                if model.status != GroupStatus::Open {
                    invalid(ix, SorsError::InvalidStatus)
                } else if !self.expired {
                    invalid(ix, SorsError::NotExpired)
                } else {
                    model.status = GroupStatus::Frozen;
                    valid(ix)
                }
            }
            Action::Resolve(i) => {
                let ix = m.resolve(signer, i);
                if model.winner.is_some() {
                    invalid(ix, SorsError::AlreadyResolved)
                } else if !self.expired {
                    invalid(ix, SorsError::NotExpired)
                } else if i != self.settled_atom {
                    invalid(ix, SorsError::InvalidMint)
                } else {
                    model.winner = Some(i);
                    model.status = GroupStatus::Resolved;
                    valid(ix)
                }
            }
            Action::Redeem(i) => {
                let ix = m.redeem(i, AMOUNT);
                match model.winner {
                    None => invalid(ix, SorsError::InvalidStatus),
                    Some(winner) if winner != i => invalid(ix, SorsError::NotWinningOutcome),
                    Some(_) if model.claims[i] < AMOUNT => {
                        invalid(ix, SorsError::InsufficientBalance)
                    }
                    Some(_) => valid(model.redeem(m, AMOUNT)),
                }
            }
            Action::Exit => {
                if model.winner.is_none() {
                    invalid(m.exit(None, AMOUNT, 0), SorsError::InvalidStatus)
                } else {
                    valid(model.exit(m, AMOUNT))
                }
            }
            Action::BurnAtom(i) => {
                let ix = m.burn(m.claim(i), m.mint(i), SPL_AMOUNT);
                if model.claims[i] < SPL_AMOUNT {
                    (ix, Some(insufficient))
                } else {
                    model.claims[i] -= SPL_AMOUNT;
                    valid(ix)
                }
            }
            Action::BurnWrapper => {
                let mint = m.wrapper_mint(m.checked_wrapper_mask());
                let ix = m.burn(ata(m.user, mint), mint, SPL_AMOUNT);
                if model.wrapped < SPL_AMOUNT {
                    (ix, Some(insufficient))
                } else {
                    model.wrapped -= SPL_AMOUNT;
                    valid(ix)
                }
            }
            Action::DonateVault => {
                model.cash -= SPL_AMOUNT;
                model.vault += SPL_AMOUNT;
                valid(m.transfer(m.cash(), m.addresses.vault, SPL_AMOUNT))
            }
            Action::DonateEscrow => {
                let ix = m.transfer(
                    m.claim(0),
                    m.escrow(m.checked_wrapper_mask(), 0),
                    SPL_AMOUNT,
                );
                if model.claims[0] < SPL_AMOUNT {
                    (ix, Some(insufficient))
                } else {
                    model.claims[0] -= SPL_AMOUNT;
                    model.escrow[0] += SPL_AMOUNT;
                    valid(ix)
                }
            }
        }
    }

    fn explore(
        &self,
        svm: &LiteSVM,
        ledger: &Ledger,
        depth: u32,
        counts: &mut [(usize, usize)],
    ) -> usize {
        if depth == 0 {
            return 0;
        }
        let mut edges = 0;
        // Retain failed prefixes: the next transaction must start from the rolled-back state.
        for (i, &action) in self.alphabet.iter().enumerate() {
            let mut child = svm.clone();
            let mut after = ledger.clone();
            let (ix, expected_error) = self.transition(action, &mut after);
            let payer = if matches!(action, Action::Freeze | Action::Resolve(_)) {
                self.outsider
            } else {
                self.owner
            };
            if let Some(error) = expected_error {
                reject(&mut child, payer, &[self.market], &[ix], 0, error);
                counts[i].1 += 1;
            } else {
                ok(&mut child, payer, ix);
                counts[i].0 += 1;
            }
            after.check(&child, self.market);
            edges += 1 + self.explore(&child, &after, depth - 1, counts);
        }
        edges
    }
}

fn exhaustive(n: usize) {
    let (mut svm, owner) = environment();
    warp_timestamp(&mut svm, EXPIRY - 1);
    let outsider = funded_signer(&mut svm);
    // Independent roots are necessary because a group commits to exactly one price.
    let mut successful_actions = Vec::new();
    for winner in 0..n {
        let mut svm = svm.clone();
        let id = winner as u64;
        let mut market = Market::new(owner.pubkey(), id, n);
        market.proof = Proof::single(market.addresses.group, EXPIRY, id * 100 + 1);
        let mut ledger = Ledger::new(CASH);
        ok(&mut svm, &owner, market.initialize(id));
        ledger.check(&svm, &market);
        init_atoms(&mut svm, &owner, &market, &ledger);
        let reserve = reserve_bound(B, n).unwrap();
        ok(
            &mut svm,
            &owner,
            lp_deposit_ix(market.user, market.addresses, reserve),
        );
        ledger.lp = reserve;
        ledger.vault = reserve;
        ledger.cash -= reserve;
        ledger.check(&svm, &market);
        ok(
            &mut svm,
            &owner,
            open_group_ix(market.user, market.addresses),
        );
        ledger.status = GroupStatus::Open;
        ledger.check(&svm, &market);
        ok(&mut svm, &owner, ledger.set(&market, 2 * AMOUNT, true));
        ledger.check(&svm, &market);
        if n == 3 {
            setup_wrapper(&mut svm, &owner, &market, &mut ledger);
            ok(&mut svm, &owner, ledger.convert(&market, AMOUNT, true));
            ledger.check(&svm, &market);
        }
        for expired in [false, true] {
            warp_timestamp(&mut svm, if expired { EXPIRY } else { EXPIRY - 1 });
            let trace = Trace {
                market: &market,
                owner: &owner,
                outsider: &outsider,
                settled_atom: winner,
                expired,
                alphabet: alphabet(&market),
            };
            let size = trace.alphabet.len();
            successful_actions.resize(size, (0, 0));
            assert_eq!(
                trace.explore(&svm, &ledger, DEPTH, &mut successful_actions),
                (1..=DEPTH).map(|depth| size.pow(depth)).sum::<usize>(),
            );
        }
        for action in [Action::Resolve(winner), Action::Redeem(winner)] {
            let i = alphabet(&market).iter().position(|&a| a == action).unwrap();
            assert!(successful_actions[i].0 > 0, "{action:?}");
        }
    }
    assert!(
        successful_actions.iter().all(|&(passed, _)| passed > 0),
        "{successful_actions:?}"
    );
    assert!(successful_actions.iter().any(|&(_, failed)| failed > 0));
}

#[test]
fn exhaustive_two_atom_transitions() {
    exhaustive(2);
}

#[test]
fn exhaustive_three_atom_transitions() {
    exhaustive(3);
}
