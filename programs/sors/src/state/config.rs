use anchor_lang::prelude::*;

/// Global configuration PDA (`config`). Initialized once; read-only afterwards.
#[account]
#[derive(InitSpace)]
pub struct Config {
    pub version: u8,
    pub bump: u8,
    pub test_mint_bump: u8,
    /// Canonical test collateral mint (`test-mint` PDA).
    pub test_mint: Pubkey,
}
