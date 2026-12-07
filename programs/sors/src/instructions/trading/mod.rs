//! Complete-set split/merge and quadratic AMM buy/sell.
//!
//! Remaining accounts: `(atom_mint_i, user_atom_ata_i)` for every selected atom in ascending
//! index order (all `n` atoms for split/merge). Both writable.

use anchor_lang::prelude::*;
use anchor_spl::token::{Token, TokenAccount};

use crate::constants::*;
use crate::errors::SorsError;
use crate::state::{Config, Group};

/// Shared by `split`, `merge`, `buy` and `sell`.
#[derive(Accounts)]
pub struct Trade<'info> {
    pub user: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub group: Account<'info, Group>,
    #[account(mut, associated_token::mint = config.test_mint, associated_token::authority = group)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, associated_token::mint = config.test_mint, associated_token::authority = user)]
    pub user_collateral: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_split(_ctx: Context<Trade>, _amount: u64) -> Result<()> {
    err!(SorsError::NotImplemented)
}

pub fn handle_merge(_ctx: Context<Trade>, _amount: u64) -> Result<()> {
    err!(SorsError::NotImplemented)
}

pub fn handle_buy(_ctx: Context<Trade>, _mask: u16, _amount: u64, _max_payment: u64) -> Result<()> {
    err!(SorsError::NotImplemented)
}

pub fn handle_sell(
    _ctx: Context<Trade>,
    _mask: u16,
    _amount: u64,
    _min_receipt: u64,
) -> Result<()> {
    err!(SorsError::NotImplemented)
}
