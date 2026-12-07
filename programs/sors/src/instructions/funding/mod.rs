//! Config, faucet, group creation, LP funding, open and cancel.

use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{Mint, Token, TokenAccount};

use crate::constants::*;
use crate::errors::SorsError;
use crate::state::{Config, Group};

#[derive(Accounts)]
pub struct InitializeConfig<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init, payer = payer, space = 8 + Config::INIT_SPACE, seeds = [CONFIG_SEED], bump)]
    pub config: Account<'info, Config>,
    #[account(
        init,
        payer = payer,
        seeds = [TEST_MINT_SEED],
        bump,
        mint::decimals = TOKEN_DECIMALS,
        mint::authority = config,
    )]
    pub test_mint: Account<'info, Mint>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn handle_initialize_config(_ctx: Context<InitializeConfig>) -> Result<()> {
    err!(SorsError::NotImplemented)
}

#[derive(Accounts)]
pub struct Faucet<'info> {
    pub user: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, address = config.test_mint @ SorsError::InvalidMint)]
    pub test_mint: Account<'info, Mint>,
    #[account(mut, associated_token::mint = test_mint, associated_token::authority = user)]
    pub user_collateral: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_faucet(_ctx: Context<Faucet>, _amount: u64) -> Result<()> {
    err!(SorsError::NotImplemented)
}

#[derive(Accounts)]
#[instruction(group_id: u64)]
pub struct InitializeGroup<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(address = config.test_mint @ SorsError::InvalidMint)]
    pub test_mint: Account<'info, Mint>,
    #[account(
        init,
        payer = creator,
        space = 8 + Group::INIT_SPACE,
        seeds = [GROUP_SEED, creator.key().as_ref(), &group_id.to_le_bytes()],
        bump,
    )]
    pub group: Account<'info, Group>,
    #[account(
        init,
        payer = creator,
        associated_token::mint = test_mint,
        associated_token::authority = group,
    )]
    pub vault: Account<'info, TokenAccount>,
    #[account(
        init,
        payer = creator,
        seeds = [LP_MINT_SEED, group.key().as_ref()],
        bump,
        mint::decimals = TOKEN_DECIMALS,
        mint::authority = group,
    )]
    pub lp_mint: Account<'info, Mint>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[allow(clippy::too_many_arguments)]
pub fn handle_initialize_group(
    _ctx: Context<InitializeGroup>,
    _group_id: u64,
    _asset_label: String,
    _expiry: i64,
    _strikes: Vec<u64>,
    _b: u64,
    _fee_bps: u16,
    _root: [u8; 32],
    _depth: u8,
    _leaf_index: u32,
) -> Result<()> {
    err!(SorsError::NotImplemented)
}

#[derive(Accounts)]
#[instruction(index: u8)]
pub struct InitializeAtom<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(mut, has_one = creator @ SorsError::InvalidAuthority)]
    pub group: Account<'info, Group>,
    #[account(
        init,
        payer = creator,
        seeds = [ATOM_MINT_SEED, group.key().as_ref(), &[index]],
        bump,
        mint::decimals = TOKEN_DECIMALS,
        mint::authority = group,
    )]
    pub atom_mint: Account<'info, Mint>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn handle_initialize_atom(_ctx: Context<InitializeAtom>, _index: u8) -> Result<()> {
    err!(SorsError::NotImplemented)
}

/// Shared by `lp_deposit` and `lp_withdraw_funding`.
#[derive(Accounts)]
pub struct LpFunding<'info> {
    pub user: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    pub group: Account<'info, Group>,
    #[account(mut, associated_token::mint = config.test_mint, associated_token::authority = group)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, seeds = [LP_MINT_SEED, group.key().as_ref()], bump = group.lp_mint_bump)]
    pub lp_mint: Account<'info, Mint>,
    #[account(mut, associated_token::mint = config.test_mint, associated_token::authority = user)]
    pub user_collateral: Account<'info, TokenAccount>,
    #[account(mut, associated_token::mint = lp_mint, associated_token::authority = user)]
    pub user_lp: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_lp_deposit(_ctx: Context<LpFunding>, _amount: u64) -> Result<()> {
    err!(SorsError::NotImplemented)
}

pub fn handle_lp_withdraw_funding(
    _ctx: Context<LpFunding>,
    _shares: u64,
    _min_receipt: u64,
) -> Result<()> {
    err!(SorsError::NotImplemented)
}

#[derive(Accounts)]
pub struct OpenGroup<'info> {
    pub creator: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, has_one = creator @ SorsError::InvalidAuthority)]
    pub group: Account<'info, Group>,
    #[account(associated_token::mint = config.test_mint, associated_token::authority = group)]
    pub vault: Account<'info, TokenAccount>,
    #[account(seeds = [LP_MINT_SEED, group.key().as_ref()], bump = group.lp_mint_bump)]
    pub lp_mint: Account<'info, Mint>,
}

pub fn handle_open_group(_ctx: Context<OpenGroup>) -> Result<()> {
    err!(SorsError::NotImplemented)
}

#[derive(Accounts)]
pub struct CancelGroup<'info> {
    pub signer: Signer<'info>,
    #[account(mut)]
    pub group: Account<'info, Group>,
}

pub fn handle_cancel_group(_ctx: Context<CancelGroup>) -> Result<()> {
    err!(SorsError::NotImplemented)
}
