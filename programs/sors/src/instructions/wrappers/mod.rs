//! Union wrapper setup, activation, wrap and unwrap.

use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{Mint, Token, TokenAccount};

use crate::constants::*;
use crate::errors::SorsError;
use crate::state::{Group, Wrapper};

#[derive(Accounts)]
#[instruction(mask: u16)]
pub struct InitializeWrapper<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub group: Account<'info, Group>,
    #[account(
        init,
        payer = payer,
        space = 8 + Wrapper::INIT_SPACE,
        seeds = [WRAPPER_SEED, group.key().as_ref(), &mask.to_le_bytes()],
        bump,
    )]
    pub wrapper: Account<'info, Wrapper>,
    #[account(
        init,
        payer = payer,
        seeds = [WRAP_MINT_SEED, group.key().as_ref(), &mask.to_le_bytes()],
        bump,
        mint::decimals = TOKEN_DECIMALS,
        mint::authority = wrapper,
    )]
    pub wrapper_mint: Account<'info, Mint>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn handle_initialize_wrapper(_ctx: Context<InitializeWrapper>, _mask: u16) -> Result<()> {
    err!(SorsError::NotImplemented)
}

#[derive(Accounts)]
#[instruction(index: u8)]
pub struct InitializeWrapperEscrow<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub group: Account<'info, Group>,
    #[account(
        mut,
        has_one = group @ SorsError::InvalidAccount,
        seeds = [WRAPPER_SEED, group.key().as_ref(), &wrapper.mask.to_le_bytes()],
        bump = wrapper.bump,
    )]
    pub wrapper: Account<'info, Wrapper>,
    #[account(
        seeds = [ATOM_MINT_SEED, group.key().as_ref(), &[index]],
        bump,
    )]
    pub atom_mint: Account<'info, Mint>,
    #[account(
        init,
        payer = payer,
        associated_token::mint = atom_mint,
        associated_token::authority = wrapper,
    )]
    pub escrow: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn handle_initialize_wrapper_escrow(
    _ctx: Context<InitializeWrapperEscrow>,
    _index: u8,
) -> Result<()> {
    err!(SorsError::NotImplemented)
}

/// Remaining accounts: `(atom_mint_i, wrapper_escrow_ata_i)` for each mask bit, ascending.
#[derive(Accounts)]
pub struct ActivateWrapper<'info> {
    pub signer: Signer<'info>,
    pub group: Account<'info, Group>,
    #[account(
        mut,
        has_one = group @ SorsError::InvalidAccount,
        seeds = [WRAPPER_SEED, group.key().as_ref(), &wrapper.mask.to_le_bytes()],
        bump = wrapper.bump,
    )]
    pub wrapper: Account<'info, Wrapper>,
}

pub fn handle_activate_wrapper(_ctx: Context<ActivateWrapper>) -> Result<()> {
    err!(SorsError::NotImplemented)
}

/// Shared by `wrap` and `unwrap`. Remaining accounts:
/// `(atom_mint_i, user_atom_ata_i, wrapper_escrow_ata_i)` for each mask bit, ascending.
#[derive(Accounts)]
pub struct WrapClaims<'info> {
    pub user: Signer<'info>,
    pub group: Account<'info, Group>,
    #[account(
        has_one = group @ SorsError::InvalidAccount,
        seeds = [WRAPPER_SEED, group.key().as_ref(), &wrapper.mask.to_le_bytes()],
        bump = wrapper.bump,
    )]
    pub wrapper: Account<'info, Wrapper>,
    #[account(
        mut,
        seeds = [WRAP_MINT_SEED, group.key().as_ref(), &wrapper.mask.to_le_bytes()],
        bump = wrapper.mint_bump,
    )]
    pub wrapper_mint: Account<'info, Mint>,
    #[account(mut, associated_token::mint = wrapper_mint, associated_token::authority = user)]
    pub user_wrapper: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_wrap(_ctx: Context<WrapClaims>, _amount: u64) -> Result<()> {
    err!(SorsError::NotImplemented)
}

pub fn handle_unwrap(_ctx: Context<WrapClaims>, _amount: u64) -> Result<()> {
    err!(SorsError::NotImplemented)
}
