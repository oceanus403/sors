//! Freeze, scenario resolution, winner redemption and residual LP exit.

use anchor_lang::prelude::*;
use anchor_spl::token::{Mint, Token, TokenAccount};

use crate::constants::*;
use crate::errors::SorsError;
use crate::state::{Config, Group};

#[derive(Accounts)]
pub struct FreezeGroup<'info> {
    pub signer: Signer<'info>,
    #[account(mut)]
    pub group: Account<'info, Group>,
}

pub fn handle_freeze(_ctx: Context<FreezeGroup>) -> Result<()> {
    err!(SorsError::NotImplemented)
}

/// `winning_mint` must be the canonical atomic mint of the winner computed on-chain.
#[derive(Accounts)]
pub struct Resolve<'info> {
    pub signer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub group: Account<'info, Group>,
    #[account(associated_token::mint = config.test_mint, associated_token::authority = group)]
    pub vault: Account<'info, TokenAccount>,
    pub winning_mint: Account<'info, Mint>,
}

pub fn handle_resolve(
    _ctx: Context<Resolve>,
    _price: u64,
    _nonce: [u8; 32],
    _siblings: Vec<[u8; 32]>,
) -> Result<()> {
    err!(SorsError::NotImplemented)
}

#[derive(Accounts)]
pub struct Redeem<'info> {
    pub user: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    pub group: Account<'info, Group>,
    #[account(mut, associated_token::mint = config.test_mint, associated_token::authority = group)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut)]
    pub winning_mint: Account<'info, Mint>,
    #[account(mut, associated_token::mint = winning_mint, associated_token::authority = user)]
    pub user_claim: Account<'info, TokenAccount>,
    #[account(mut, associated_token::mint = config.test_mint, associated_token::authority = user)]
    pub user_collateral: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_redeem(_ctx: Context<Redeem>, _amount: u64) -> Result<()> {
    err!(SorsError::NotImplemented)
}

/// `winning_mint` is required for Resolved groups and must be omitted for Canceled groups.
#[derive(Accounts)]
pub struct LpExit<'info> {
    pub user: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    pub group: Account<'info, Group>,
    #[account(mut, associated_token::mint = config.test_mint, associated_token::authority = group)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, seeds = [LP_MINT_SEED, group.key().as_ref()], bump = group.lp_mint_bump)]
    pub lp_mint: Account<'info, Mint>,
    #[account(mut, associated_token::mint = lp_mint, associated_token::authority = user)]
    pub user_lp: Account<'info, TokenAccount>,
    #[account(mut, associated_token::mint = config.test_mint, associated_token::authority = user)]
    pub user_collateral: Account<'info, TokenAccount>,
    pub winning_mint: Option<Account<'info, Mint>>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_lp_exit(_ctx: Context<LpExit>, _shares: u64, _min_receipt: u64) -> Result<()> {
    err!(SorsError::NotImplemented)
}
