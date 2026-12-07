use anchor_lang::prelude::*;

/// Union wrapper PDA (`wrapper`, group, mask u16 LE).
#[account]
#[derive(InitSpace)]
pub struct Wrapper {
    pub version: u8,
    pub bump: u8,
    pub mint_bump: u8,
    pub active: bool,
    pub mask: u16,
    /// Bit i set once the canonical escrow ATA for atom i has been created.
    pub escrow_init_mask: u16,
    pub group: Pubkey,
}

impl Wrapper {
    pub fn escrows_complete(&self) -> bool {
        self.escrow_init_mask == self.mask
    }
}
