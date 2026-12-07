//! Config, faucet, group creation, LP funding, open and cancel.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::program_option::COption;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Burn, Mint, MintTo, Token, TokenAccount, Transfer};

use crate::constants::*;
use crate::errors::SorsError;
use crate::events::{GroupCanceled, GroupCreated, GroupOpened, LpDeposited, LpWithdrawn};
use crate::state::{Config, Group, GroupStatus};
use crate::validation::ata_address;

fn require_no_remaining(remaining: &[AccountInfo]) -> Result<()> {
    require!(remaining.is_empty(), SorsError::MalformedAccountList);
    Ok(())
}

fn validate_amount(amount: u64, max: u64) -> Result<()> {
    require!((1..=max).contains(&amount), SorsError::InvalidAmount);
    Ok(())
}

fn validate_mint(mint: &Mint, authority: Pubkey) -> Result<()> {
    require!(mint.decimals == TOKEN_DECIMALS, SorsError::InvalidMint);
    require!(
        mint.mint_authority == COption::Some(authority) && mint.freeze_authority == COption::None,
        SorsError::InvalidAuthority
    );
    Ok(())
}

fn validate_mint_address(mint: Pubkey, seeds: &[&[u8]]) -> Result<bool> {
    let expected = Pubkey::create_program_address(seeds, &crate::ID)
        .map_err(|_| error!(SorsError::InvalidMint))?;
    require_keys_eq!(mint, expected, SorsError::InvalidMint);
    Ok(true)
}

fn validate_ata(account: &Account<TokenAccount>, owner: Pubkey, mint: Pubkey) -> Result<bool> {
    require_keys_eq!(account.mint, mint, SorsError::InvalidMint);
    require_keys_eq!(account.owner, owner, SorsError::InvalidAuthority);
    require_keys_eq!(
        account.key(),
        ata_address(&owner, &mint),
        SorsError::InvalidAccount
    );
    Ok(true)
}

fn require_funding(group: &Group) -> Result<()> {
    require!(
        group.status == GroupStatus::Funding,
        SorsError::InvalidStatus
    );
    Ok(())
}

fn require_active_funding(group: &Group) -> Result<()> {
    require_funding(group)?;
    require!(
        !group.is_expired(Clock::get()?.unix_timestamp),
        SorsError::Expired
    );
    Ok(())
}

macro_rules! group_signer_seeds {
    ($group:expr) => {
        &[
            GROUP_SEED,
            $group.creator.as_ref(),
            &$group.group_id.to_le_bytes(),
            &[$group.bump],
        ]
    };
}

#[derive(Accounts)]
pub struct InitializeConfig<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init_if_needed, payer = payer, space = 8 + Config::INIT_SPACE, seeds = [CONFIG_SEED], bump)]
    pub config: Account<'info, Config>,
    #[account(
        init_if_needed,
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

pub fn handle_initialize_config(ctx: Context<InitializeConfig>) -> Result<()> {
    require_no_remaining(ctx.remaining_accounts)?;
    require!(
        ctx.accounts.config.version == 0,
        SorsError::AlreadyInitialized
    );
    ctx.accounts.config.set_inner(Config {
        version: STATE_VERSION,
        bump: ctx.bumps.config,
        test_mint_bump: ctx.bumps.test_mint,
        test_mint: ctx.accounts.test_mint.key(),
    });
    Ok(())
}

#[derive(Accounts)]
pub struct Faucet<'info> {
    pub user: Signer<'info>,
    #[account(
        seeds = [CONFIG_SEED], bump = config.bump,
        constraint = test_mint.key() == config.test_mint @ SorsError::InvalidMint,
        constraint = validate_ata(&user_collateral, user.key(), test_mint.key())?,
    )]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        seeds = [TEST_MINT_SEED], bump = config.test_mint_bump,
        address = config.test_mint @ SorsError::InvalidMint,
    )]
    pub test_mint: Account<'info, Mint>,
    #[account(mut, associated_token::mint = test_mint, associated_token::authority = user)]
    pub user_collateral: Account<'info, TokenAccount>,
    /// CHECK: Must be the executable legacy SPL Token program.
    #[account(address = token::ID @ SorsError::InvalidTokenProgram, executable)]
    pub token_program: UncheckedAccount<'info>,
}

pub fn handle_faucet(ctx: Context<Faucet>, amount: u64) -> Result<()> {
    require_no_remaining(ctx.remaining_accounts)?;
    validate_amount(amount, MAX_FAUCET_AMOUNT)?;
    let a = ctx.accounts;
    validate_mint(&a.test_mint, a.config.key())?;
    token::mint_to(
        CpiContext::new_with_signer(
            token::ID,
            MintTo {
                mint: a.test_mint.to_account_info(),
                to: a.user_collateral.to_account_info(),
                authority: a.config.to_account_info(),
            },
            &[&[CONFIG_SEED, &[a.config.bump]]],
        ),
        amount,
    )
}

#[derive(Accounts)]
#[instruction(group_id: u64)]
pub struct InitializeGroup<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        seeds = [TEST_MINT_SEED], bump = config.test_mint_bump,
        address = config.test_mint @ SorsError::InvalidMint,
    )]
    pub test_mint: Account<'info, Mint>,
    #[account(
        init_if_needed,
        payer = creator,
        space = 8 + Group::INIT_SPACE,
        seeds = [GROUP_SEED, creator.key().as_ref(), &group_id.to_le_bytes()],
        bump,
        constraint = test_mint.key() == config.test_mint @ SorsError::InvalidMint,
    )]
    pub group: Account<'info, Group>,
    #[account(
        init_if_needed,
        payer = creator,
        associated_token::mint = test_mint,
        associated_token::authority = group,
    )]
    pub vault: Account<'info, TokenAccount>,
    #[account(
        init_if_needed,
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
    ctx: Context<InitializeGroup>,
    group_id: u64,
    asset_label: String,
    expiry: i64,
    strikes: Vec<u64>,
    b: u64,
    fee_bps: u16,
    root: [u8; 32],
    depth: u8,
    leaf_index: u32,
) -> Result<()> {
    require_no_remaining(ctx.remaining_accounts)?;
    let a = ctx.accounts;
    require!(a.group.version == 0, SorsError::AlreadyInitialized);
    validate_mint(&a.test_mint, a.config.key())?;
    require!(
        (MIN_ATOMS - 1..=MAX_STRIKES).contains(&strikes.len()),
        SorsError::InvalidOutcomeCount
    );
    sors_math::validate_strikes(&strikes).map_err(|_| error!(SorsError::InvalidStrikes))?;
    require!(
        (MIN_LIQUIDITY_B..=MAX_LIQUIDITY_B).contains(&b),
        SorsError::InvalidLiquidity
    );
    require!(fee_bps <= MAX_FEE_BPS, SorsError::InvalidFee);
    require!(
        expiry > Clock::get()?.unix_timestamp,
        SorsError::InvalidExpiry
    );
    require!(
        (1..=MAX_ASSET_LABEL_LEN).contains(&asset_label.len()) && asset_label.is_ascii(),
        SorsError::InvalidAssetLabel
    );
    require!(
        depth <= MAX_PROOF_DEPTH && leaf_index < (1u32 << depth) && root != [0; 32],
        SorsError::InvalidCommitment
    );
    let n = u8::try_from(strikes.len() + 1).map_err(|_| SorsError::ArithmeticOverflow)?;
    let asset_label_len =
        u8::try_from(asset_label.len()).map_err(|_| SorsError::ArithmeticOverflow)?;
    let mut label_slots = [0; MAX_ASSET_LABEL_LEN];
    label_slots[..asset_label.len()].copy_from_slice(asset_label.as_bytes());
    let mut strike_slots = [0; MAX_STRIKES];
    strike_slots[..strikes.len()].copy_from_slice(&strikes);
    a.group.set_inner(Group {
        version: STATE_VERSION,
        bump: ctx.bumps.group,
        status: GroupStatus::Funding,
        n,
        fee_bps,
        depth,
        atom_init_mask: 0,
        lp_mint_bump: ctx.bumps.lp_mint,
        atom_mint_bumps: [0; MAX_ATOMS],
        asset_label_len,
        asset_label: label_slots,
        creator: a.creator.key(),
        group_id,
        expiry,
        strikes: strike_slots,
        b,
        root,
        leaf_index,
        q: [0; MAX_ATOMS],
        l: [0; MAX_ATOMS],
        winner: None,
        terminal_price: None,
    });
    emit!(GroupCreated {
        group: a.group.key(),
        creator: a.creator.key(),
        group_id,
        n,
        expiry,
        b,
        fee_bps,
    });
    Ok(())
}

#[derive(Accounts)]
#[instruction(index: u8)]
pub struct InitializeAtom<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(
        mut, has_one = creator @ SorsError::InvalidAuthority,
        seeds = [GROUP_SEED, group.creator.as_ref(), &group.group_id.to_le_bytes()],
        bump = group.bump,
    )]
    pub group: Account<'info, Group>,
    #[account(
        init_if_needed,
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

pub fn handle_initialize_atom(ctx: Context<InitializeAtom>, index: u8) -> Result<()> {
    require_no_remaining(ctx.remaining_accounts)?;
    let group = &mut ctx.accounts.group;
    require_active_funding(group)?;
    require!(index < group.n, SorsError::InvalidIndex);
    let bit = 1u16 << index;
    require!(
        group.atom_init_mask & bit == 0,
        SorsError::AlreadyInitialized
    );
    group.atom_init_mask |= bit;
    group.atom_mint_bumps[usize::from(index)] = ctx.bumps.atom_mint;
    Ok(())
}

/// Shared by `lp_deposit` and `lp_withdraw_funding`.
#[derive(Accounts)]
pub struct LpFunding<'info> {
    pub user: Signer<'info>,
    #[account(
        seeds = [CONFIG_SEED], bump = config.bump,
        constraint = validate_mint_address(lp_mint.key(), &[LP_MINT_SEED, group.key().as_ref(), &[group.lp_mint_bump]])?,
        constraint = validate_ata(&vault, group.key(), config.test_mint)?,
        constraint = validate_ata(&user_collateral, user.key(), config.test_mint)?,
        constraint = validate_ata(&user_lp, user.key(), lp_mint.key())?,
    )]
    pub config: Account<'info, Config>,
    #[account(
        seeds = [GROUP_SEED, group.creator.as_ref(), &group.group_id.to_le_bytes()],
        bump = group.bump,
    )]
    pub group: Account<'info, Group>,
    #[account(mut, associated_token::mint = config.test_mint, associated_token::authority = group)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, seeds = [LP_MINT_SEED, group.key().as_ref()], bump = group.lp_mint_bump)]
    pub lp_mint: Account<'info, Mint>,
    #[account(mut, associated_token::mint = config.test_mint, associated_token::authority = user)]
    pub user_collateral: Account<'info, TokenAccount>,
    #[account(mut, associated_token::mint = lp_mint, associated_token::authority = user)]
    pub user_lp: Account<'info, TokenAccount>,
    /// CHECK: Must be the executable legacy SPL Token program.
    #[account(address = token::ID @ SorsError::InvalidTokenProgram, executable)]
    pub token_program: UncheckedAccount<'info>,
}

pub fn handle_lp_deposit(ctx: Context<LpFunding>, amount: u64) -> Result<()> {
    require_no_remaining(ctx.remaining_accounts)?;
    let a = ctx.accounts;
    let liability = validate_lp_funding(a, amount)?;
    require!(
        a.user_collateral.amount >= amount,
        SorsError::InsufficientBalance
    );
    token::transfer(
        CpiContext::new(
            token::ID,
            Transfer {
                from: a.user_collateral.to_account_info(),
                to: a.vault.to_account_info(),
                authority: a.user.to_account_info(),
            },
        ),
        amount,
    )?;
    token::mint_to(
        CpiContext::new_with_signer(
            token::ID,
            MintTo {
                mint: a.lp_mint.to_account_info(),
                to: a.user_lp.to_account_info(),
                authority: a.group.to_account_info(),
            },
            &[group_signer_seeds!(a.group)],
        ),
        amount,
    )?;
    a.vault.reload()?;
    require!(a.vault.amount >= liability, SorsError::SolvencyViolation);
    emit!(LpDeposited {
        group: a.group.key(),
        user: a.user.key(),
        amount
    });
    Ok(())
}

pub fn handle_lp_withdraw_funding(
    ctx: Context<LpFunding>,
    shares: u64,
    min_receipt: u64,
) -> Result<()> {
    require_no_remaining(ctx.remaining_accounts)?;
    let a = ctx.accounts;
    let liability = validate_lp_funding(a, shares)?;
    require!(shares >= min_receipt, SorsError::SlippageExceeded);
    require!(
        a.user_lp.amount >= shares && a.lp_mint.supply >= shares,
        SorsError::InsufficientBalance
    );
    let vault_after = a
        .vault
        .amount
        .checked_sub(shares)
        .ok_or(SorsError::InsufficientBalance)?;
    require!(vault_after >= liability, SorsError::SolvencyViolation);
    token::burn(
        CpiContext::new(
            token::ID,
            Burn {
                mint: a.lp_mint.to_account_info(),
                from: a.user_lp.to_account_info(),
                authority: a.user.to_account_info(),
            },
        ),
        shares,
    )?;
    token::transfer(
        CpiContext::new_with_signer(
            token::ID,
            Transfer {
                from: a.vault.to_account_info(),
                to: a.user_collateral.to_account_info(),
                authority: a.group.to_account_info(),
            },
            &[group_signer_seeds!(a.group)],
        ),
        shares,
    )?;
    a.vault.reload()?;
    require!(a.vault.amount >= liability, SorsError::SolvencyViolation);
    emit!(LpWithdrawn {
        group: a.group.key(),
        user: a.user.key(),
        shares,
        amount: shares
    });
    Ok(())
}

fn validate_lp_funding(a: &LpFunding, amount: u64) -> Result<u64> {
    require_active_funding(&a.group)?;
    validate_amount(amount, MAX_QUANTITY)?;
    validate_mint(&a.lp_mint, a.group.key())?;
    let liability = a.group.max_liability();
    require!(a.vault.amount >= liability, SorsError::SolvencyViolation);
    Ok(liability)
}

#[derive(Accounts)]
pub struct OpenGroup<'info> {
    pub creator: Signer<'info>,
    #[account(
        seeds = [CONFIG_SEED], bump = config.bump,
        constraint = validate_mint_address(lp_mint.key(), &[LP_MINT_SEED, group.key().as_ref(), &[group.lp_mint_bump]])?,
        constraint = validate_ata(&vault, group.key(), config.test_mint)?,
    )]
    pub config: Account<'info, Config>,
    #[account(
        mut, has_one = creator @ SorsError::InvalidAuthority,
        seeds = [GROUP_SEED, group.creator.as_ref(), &group.group_id.to_le_bytes()],
        bump = group.bump,
    )]
    pub group: Account<'info, Group>,
    #[account(associated_token::mint = config.test_mint, associated_token::authority = group)]
    pub vault: Account<'info, TokenAccount>,
    #[account(seeds = [LP_MINT_SEED, group.key().as_ref()], bump = group.lp_mint_bump)]
    pub lp_mint: Account<'info, Mint>,
}

pub fn handle_open_group(ctx: Context<OpenGroup>) -> Result<()> {
    require_no_remaining(ctx.remaining_accounts)?;
    let a = ctx.accounts;
    let group = &mut a.group;
    require_active_funding(group)?;
    require!(group.all_atoms_initialized(), SorsError::NotInitialized);
    validate_mint(&a.lp_mint, group.key())?;
    require!(a.lp_mint.supply > 0, SorsError::InsufficientBalance);
    require!(
        group.q == [0; MAX_ATOMS] && group.l == [0; MAX_ATOMS],
        SorsError::SolvencyViolation
    );
    let reserve = sors_math::reserve_bound(group.b, group.n())
        .map_err(|_| error!(SorsError::ArithmeticOverflow))?;
    require!(a.vault.amount >= reserve, SorsError::InsufficientReserve);
    group.status = GroupStatus::Open;
    emit!(GroupOpened {
        group: group.key(),
        vault_amount: a.vault.amount,
        lp_supply: a.lp_mint.supply,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct CancelGroup<'info> {
    pub signer: Signer<'info>,
    #[account(
        mut,
        seeds = [GROUP_SEED, group.creator.as_ref(), &group.group_id.to_le_bytes()],
        bump = group.bump,
    )]
    pub group: Account<'info, Group>,
}

pub fn handle_cancel_group(ctx: Context<CancelGroup>) -> Result<()> {
    require_no_remaining(ctx.remaining_accounts)?;
    let group = &mut ctx.accounts.group;
    require_funding(group)?;
    require!(
        ctx.accounts.signer.key() == group.creator
            || group.is_expired(Clock::get()?.unix_timestamp),
        SorsError::InvalidAuthority
    );
    group.status = GroupStatus::Canceled;
    emit!(GroupCanceled { group: group.key() });
    Ok(())
}
