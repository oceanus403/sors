//! Union wrapper setup, activation, wrap and unwrap.

use anchor_lang::{prelude::*, solana_program::program_option::COption};
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Burn, Mint, MintTo, Token, TokenAccount, TransferChecked};

use crate::constants::*;
use crate::errors::SorsError;
use crate::events::{Unwrapped, Wrapped, WrapperActivated, WrapperInitialized};
use crate::state::{Group, GroupStatus, Wrapper};
use crate::validation::{
    check_ata, check_atom_mint, chunk_remaining, read_mint, read_token_account, require_distinct,
    validate_wrapper_mask, SplMint,
};

fn check_group(group: &Account<Group>) -> Result<()> {
    let address = Pubkey::create_program_address(
        &[
            GROUP_SEED,
            group.creator.as_ref(),
            &group.group_id.to_le_bytes(),
            &[group.bump],
        ],
        &crate::ID,
    )
    .map_err(|_| error!(SorsError::InvalidAccount))?;
    require_keys_eq!(group.key(), address, SorsError::InvalidAccount);
    Ok(())
}

fn require_open(group: &Group) -> Result<()> {
    require!(group.status == GroupStatus::Open, SorsError::InvalidStatus);
    require!(
        !group.is_expired(Clock::get()?.unix_timestamp),
        SorsError::Expired
    );
    Ok(())
}

fn check_claim_mint(mint: &SplMint, authority: Pubkey) -> Result<()> {
    require!(mint.decimals == TOKEN_DECIMALS, SorsError::InvalidMint);
    require!(
        mint.mint_authority == COption::Some(authority) && mint.freeze_authority == COption::None,
        SorsError::InvalidAuthority
    );
    Ok(())
}

fn check_atom(mint: &AccountInfo, group: &Group, group_key: &Pubkey, index: usize) -> Result<()> {
    check_atom_mint(mint, group, group_key, index)?;
    check_claim_mint(&read_mint(mint)?, *group_key)
}

fn check_distinct<'info>(
    named: &[AccountInfo<'info>],
    remaining: &[AccountInfo<'info>],
) -> Result<()> {
    let accounts: Vec<_> = named.iter().chain(remaining).collect();
    require_distinct(&accounts)
}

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

pub fn handle_initialize_wrapper(ctx: Context<InitializeWrapper>, mask: u16) -> Result<()> {
    require!(
        ctx.remaining_accounts.is_empty(),
        SorsError::MalformedAccountList
    );
    let accounts = ctx.accounts;
    check_group(&accounts.group)?;
    require_open(&accounts.group)?;
    validate_wrapper_mask(mask, accounts.group.n())?;
    accounts.wrapper.set_inner(Wrapper {
        version: STATE_VERSION,
        bump: ctx.bumps.wrapper,
        mint_bump: ctx.bumps.wrapper_mint,
        active: false,
        mask,
        escrow_init_mask: 0,
        group: accounts.group.key(),
    });
    emit!(WrapperInitialized {
        group: accounts.group.key(),
        wrapper: accounts.wrapper.key(),
        mask,
    });
    Ok(())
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
        init_if_needed,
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
    ctx: Context<InitializeWrapperEscrow>,
    index: u8,
) -> Result<()> {
    require!(
        ctx.remaining_accounts.is_empty(),
        SorsError::MalformedAccountList
    );
    let accounts = ctx.accounts;
    let group = &accounts.group;
    check_group(group)?;
    require_open(group)?;
    let wrapper = &mut accounts.wrapper;
    validate_wrapper_mask(wrapper.mask, group.n())?;
    require!(usize::from(index) < group.n(), SorsError::InvalidIndex);
    let bit = 1u16 << index;
    require!(wrapper.mask & bit != 0, SorsError::InvalidIndex);
    require!(
        wrapper.escrow_init_mask & bit == 0,
        SorsError::AlreadyInitialized
    );
    check_atom(
        &accounts.atom_mint.to_account_info(),
        group,
        &group.key(),
        usize::from(index),
    )?;
    check_ata(
        &accounts.escrow.to_account_info(),
        &wrapper.key(),
        &accounts.atom_mint.key(),
    )?;
    wrapper.escrow_init_mask |= bit;
    Ok(())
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

pub fn handle_activate_wrapper(ctx: Context<ActivateWrapper>) -> Result<()> {
    let accounts = ctx.accounts;
    let group = &accounts.group;
    check_group(group)?;
    require_open(group)?;
    let group_key = group.key();
    let mask = accounts.wrapper.mask;
    validate_wrapper_mask(mask, group.n())?;
    require!(!accounts.wrapper.active, SorsError::AlreadyInitialized);
    require!(
        accounts.wrapper.escrows_complete(),
        SorsError::NotInitialized
    );
    let legs = chunk_remaining(ctx.remaining_accounts, mask, 2)?;
    require_distinct(&ctx.remaining_accounts.iter().collect::<Vec<_>>())?;
    let named = [accounts.signer.key(), group_key, accounts.wrapper.key()];
    require!(
        ctx.remaining_accounts
            .iter()
            .all(|info| !named.contains(info.key)),
        SorsError::DuplicateAccount
    );
    let wrapper = &mut accounts.wrapper;
    let wrapper_key = wrapper.key();
    for (index, leg) in legs {
        check_atom(&leg[0], group, &group_key, index)?;
        check_ata(&leg[1], &wrapper_key, &leg[0].key())?;
    }
    wrapper.active = true;
    emit!(WrapperActivated {
        group: group_key,
        wrapper: wrapper_key,
        mask,
    });
    Ok(())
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

pub fn handle_wrap<'info>(ctx: Context<'info, WrapClaims<'info>>, amount: u64) -> Result<()> {
    convert(ctx, amount, true)
}

pub fn handle_unwrap<'info>(ctx: Context<'info, WrapClaims<'info>>, amount: u64) -> Result<()> {
    convert(ctx, amount, false)
}

fn convert<'info>(
    ctx: Context<'info, WrapClaims<'info>>,
    amount: u64,
    wrapping: bool,
) -> Result<()> {
    let accounts = ctx.accounts;
    let group = &accounts.group;
    check_group(group)?;
    if wrapping {
        require_open(group)?;
    } else {
        require!(
            matches!(
                group.status,
                GroupStatus::Open | GroupStatus::Frozen | GroupStatus::Resolved
            ),
            SorsError::InvalidStatus
        );
    }
    require!(
        (1..=MAX_QUANTITY).contains(&amount),
        SorsError::InvalidAmount
    );
    let group_key = group.key();
    let wrapper = &accounts.wrapper;
    let wrapper_key = wrapper.key();
    validate_wrapper_mask(wrapper.mask, group.n())?;
    require!(wrapper.active, SorsError::WrapperInactive);
    require!(wrapper.escrows_complete(), SorsError::NotInitialized);

    let legs = chunk_remaining(ctx.remaining_accounts, wrapper.mask, 3)?;
    check_distinct(&accounts.to_account_infos(), ctx.remaining_accounts)?;
    check_claim_mint(&accounts.wrapper_mint, wrapper_key)?;
    let user = accounts.user.key();
    let user_wrapper = check_ata(
        &accounts.user_wrapper.to_account_info(),
        &user,
        &accounts.wrapper_mint.key(),
    )?;
    if !wrapping {
        require!(
            user_wrapper.amount >= amount,
            SorsError::InsufficientBalance
        );
    }
    for &(index, leg) in &legs {
        let [mint, user_ata, escrow] = leg else {
            return err!(SorsError::MalformedAccountList);
        };
        require!(
            user_ata.is_writable && escrow.is_writable,
            SorsError::InvalidAccount
        );
        check_atom(mint, group, &group_key, index)?;
        let user_atom = check_ata(user_ata, &user, mint.key)?;
        let backing = check_ata(escrow, &wrapper_key, mint.key)?;
        require!(
            backing.amount >= accounts.wrapper_mint.supply,
            SorsError::SolvencyViolation
        );
        if wrapping {
            require!(user_atom.amount >= amount, SorsError::InsufficientBalance);
        }
    }

    let mask_bytes = wrapper.mask.to_le_bytes();
    let bump = [wrapper.bump];
    let seeds: &[&[&[u8]]] = &[&[WRAPPER_SEED, group_key.as_ref(), &mask_bytes, &bump]];
    if !wrapping {
        token::burn(
            CpiContext::new(
                token::ID,
                Burn {
                    mint: accounts.wrapper_mint.to_account_info(),
                    from: accounts.user_wrapper.to_account_info(),
                    authority: accounts.user.to_account_info(),
                },
            ),
            amount,
        )?;
    }
    for &(_, leg) in &legs {
        let (from, to, authority, signer_seeds) = if wrapping {
            (&leg[1], &leg[2], accounts.user.to_account_info(), &[][..])
        } else {
            (&leg[2], &leg[1], wrapper.to_account_info(), seeds)
        };
        token::transfer_checked(
            CpiContext::new_with_signer(
                token::ID,
                TransferChecked {
                    from: from.clone(),
                    mint: leg[0].clone(),
                    to: to.clone(),
                    authority,
                },
                signer_seeds,
            ),
            amount,
            TOKEN_DECIMALS,
        )?;
    }
    if wrapping {
        token::mint_to(
            CpiContext::new_with_signer(
                token::ID,
                MintTo {
                    mint: accounts.wrapper_mint.to_account_info(),
                    to: accounts.user_wrapper.to_account_info(),
                    authority: wrapper.to_account_info(),
                },
                seeds,
            ),
            amount,
        )?;
    }
    accounts.wrapper_mint.reload()?;
    for (_, leg) in legs {
        require!(
            read_token_account(&leg[2])?.amount >= accounts.wrapper_mint.supply,
            SorsError::SolvencyViolation
        );
    }
    if wrapping {
        emit!(Wrapped {
            group: group_key,
            wrapper: wrapper_key,
            user,
            amount
        });
    } else {
        emit!(Unwrapped {
            group: group_key,
            wrapper: wrapper_key,
            user,
            amount
        });
    }
    Ok(())
}
