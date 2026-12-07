use anchor_lang::prelude::*;

use crate::constants::{MAX_ASSET_LABEL_LEN, MAX_ATOMS, MAX_STRIKES};

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, InitSpace)]
pub enum GroupStatus {
    Funding,
    Open,
    Frozen,
    Resolved,
    Canceled,
}

/// Market group PDA (`group`, creator, group_id u64 LE).
///
/// Unused slots of `strikes`, `q`, `l` and `atom_mint_bumps` are zero and never read.
#[account]
#[derive(InitSpace)]
pub struct Group {
    pub version: u8,
    pub bump: u8,
    pub status: GroupStatus,
    /// Number of atomic outcomes (2..=8).
    pub n: u8,
    pub fee_bps: u16,
    /// Merkle proof depth (0..=16).
    pub depth: u8,
    /// Bit i set once atomic mint i has been initialized.
    pub atom_init_mask: u16,
    pub lp_mint_bump: u8,
    pub atom_mint_bumps: [u8; MAX_ATOMS],
    pub asset_label_len: u8,
    pub asset_label: [u8; MAX_ASSET_LABEL_LEN],
    pub creator: Pubkey,
    pub group_id: u64,
    pub expiry: i64,
    pub strikes: [u64; MAX_STRIKES],
    pub b: u64,
    pub root: [u8; 32],
    pub leaf_index: u32,
    /// Net AMM-issued units per atom.
    pub q: [i64; MAX_ATOMS],
    /// Conservative tracked liability per atom.
    pub l: [u64; MAX_ATOMS],
    pub winner: Option<u8>,
    pub terminal_price: Option<u64>,
}

impl Group {
    pub fn n(&self) -> usize {
        self.n as usize
    }

    /// Mask with one bit per active atom.
    pub fn all_mask(&self) -> u16 {
        ((1u32 << self.n) - 1) as u16
    }

    pub fn active_strikes(&self) -> &[u64] {
        &self.strikes[..self.n().saturating_sub(1)]
    }

    pub fn is_expired(&self, now: i64) -> bool {
        now >= self.expiry
    }

    /// Status after applying the logical Open -> Frozen transition at expiry.
    pub fn effective_status(&self, now: i64) -> GroupStatus {
        match self.status {
            GroupStatus::Open if self.is_expired(now) => GroupStatus::Frozen,
            s => s,
        }
    }

    pub fn all_atoms_initialized(&self) -> bool {
        self.atom_init_mask == self.all_mask()
    }

    pub fn max_liability(&self) -> u64 {
        self.l[..self.n()].iter().copied().max().unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn group(n: u8, status: GroupStatus, expiry: i64) -> Group {
        Group {
            version: 1,
            bump: 0,
            status,
            n,
            fee_bps: 0,
            depth: 0,
            atom_init_mask: 0,
            lp_mint_bump: 0,
            atom_mint_bumps: [0; MAX_ATOMS],
            asset_label_len: 0,
            asset_label: [0; MAX_ASSET_LABEL_LEN],
            creator: Pubkey::default(),
            group_id: 0,
            expiry,
            strikes: [0; MAX_STRIKES],
            b: 0,
            root: [0; 32],
            leaf_index: 0,
            q: [0; MAX_ATOMS],
            l: [0; MAX_ATOMS],
            winner: None,
            terminal_price: None,
        }
    }

    #[test]
    fn open_group_is_logically_frozen_at_expiry() {
        let g = group(4, GroupStatus::Open, 100);
        assert_eq!(g.effective_status(99), GroupStatus::Open);
        assert_eq!(g.effective_status(100), GroupStatus::Frozen);
        assert_eq!(
            group(4, GroupStatus::Funding, 100).effective_status(200),
            GroupStatus::Funding
        );
    }

    #[test]
    fn masks_and_liability() {
        let mut g = group(8, GroupStatus::Open, 0);
        assert_eq!(g.all_mask(), 0xff);
        assert_eq!(group(2, GroupStatus::Open, 0).all_mask(), 0b11);
        g.l = [1, 9, 3, 0, 0, 0, 0, 0];
        assert_eq!(g.max_liability(), 9);
    }
}
