//! Freeze, scenario resolution, winner redemption and residual LP exit.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::program_option::COption;
use anchor_spl::token::{self, Burn, Mint, Token, TokenAccount, Transfer};
use solana_sha256_hasher::hashv;

use crate::constants::*;
use crate::errors::SorsError;
use crate::events::{GroupFrozen, GroupResolved, LpExited, Redeemed};
use crate::state::{Config, Group, GroupStatus};
use crate::validation::atom_mint_address;

#[derive(Accounts)]
pub struct FreezeGroup<'info> {
    pub signer: Signer<'info>,
    #[account(mut)]
    pub group: Account<'info, Group>,
}

pub fn handle_freeze(ctx: Context<FreezeGroup>) -> Result<()> {
    let group = &mut ctx.accounts.group;
    validate_group(group, ctx.remaining_accounts)?;
    require!(group.status == GroupStatus::Open, SorsError::InvalidStatus);
    require!(
        group.is_expired(Clock::get()?.unix_timestamp),
        SorsError::NotExpired
    );

    group.status = GroupStatus::Frozen;
    emit!(GroupFrozen { group: group.key() });
    Ok(())
}

/// `winning_mint` must be the canonical atomic mint of the winner computed on-chain.
#[derive(Accounts)]
pub struct Resolve<'info> {
    pub signer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub group: Account<'info, Group>,
    #[account(
        associated_token::mint = config.test_mint,
        associated_token::authority = group,
        constraint = vault.mint == config.test_mint @ SorsError::InvalidMint,
    )]
    pub vault: Account<'info, TokenAccount>,
    pub winning_mint: Account<'info, Mint>,
}

pub fn handle_resolve(
    ctx: Context<Resolve>,
    price: u64,
    nonce: [u8; 32],
    siblings: Vec<[u8; 32]>,
) -> Result<()> {
    let group = &mut ctx.accounts.group;
    validate_group(group, ctx.remaining_accounts)?;
    validate_config(&ctx.accounts.config)?;
    require!(
        group.status != GroupStatus::Resolved,
        SorsError::AlreadyResolved
    );
    require!(
        matches!(group.status, GroupStatus::Open | GroupStatus::Frozen),
        SorsError::InvalidStatus
    );
    require!(
        group.is_expired(Clock::get()?.unix_timestamp),
        SorsError::NotExpired
    );
    verify_scenario(group, price, nonce, &siblings)?;

    let winner = sors_math::winner_index(group.active_strikes(), price)
        .map_err(|_| error!(SorsError::InvalidStrikes))?;
    require_keys_eq!(
        ctx.accounts.winning_mint.key(),
        atom_mint_address(group, &group.key(), usize::from(winner))?,
        SorsError::InvalidMint
    );
    validate_group_mint(&ctx.accounts.winning_mint, group.key())?;
    require!(
        ctx.accounts.vault.amount >= ctx.accounts.winning_mint.supply,
        SorsError::SolvencyViolation
    );

    group.winner = Some(winner);
    group.terminal_price = Some(price);
    group.status = GroupStatus::Resolved;
    emit!(GroupResolved {
        group: group.key(),
        price,
        winner
    });
    Ok(())
}

#[derive(Accounts)]
pub struct Redeem<'info> {
    pub user: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub group: Account<'info, Group>,
    #[account(mut, associated_token::mint = config.test_mint, associated_token::authority = group, constraint = vault.mint == config.test_mint @ SorsError::InvalidMint)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut)]
    pub winning_mint: Account<'info, Mint>,
    #[account(mut, associated_token::mint = winning_mint, associated_token::authority = user, constraint = user_claim.mint == winning_mint.key() @ SorsError::InvalidMint)]
    pub user_claim: Account<'info, TokenAccount>,
    #[account(mut, associated_token::mint = config.test_mint, associated_token::authority = user, constraint = user_collateral.mint == config.test_mint @ SorsError::InvalidMint)]
    pub user_collateral: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_redeem(ctx: Context<Redeem>, amount: u64) -> Result<()> {
    let accounts = ctx.accounts;
    let group = &mut accounts.group;
    validate_group(group, ctx.remaining_accounts)?;
    validate_config(&accounts.config)?;
    require!(
        group.status == GroupStatus::Resolved,
        SorsError::InvalidStatus
    );
    validate_amount(amount)?;
    let winner = usize::from(group.winner.ok_or(SorsError::InvalidIndex)?);
    require_keys_eq!(
        accounts.winning_mint.key(),
        atom_mint_address(group, &group.key(), winner)?,
        SorsError::NotWinningOutcome
    );
    validate_group_mint(&accounts.winning_mint, group.key())?;
    require!(
        accounts.vault.amount >= accounts.winning_mint.supply,
        SorsError::SolvencyViolation
    );
    require!(
        accounts.user_claim.amount >= amount,
        SorsError::InsufficientBalance
    );
    let liability_after = group.l[winner]
        .checked_sub(amount)
        .ok_or(SorsError::LiabilityBound)?;

    token::burn(
        CpiContext::new(
            accounts.token_program.key(),
            Burn {
                mint: accounts.winning_mint.to_account_info(),
                from: accounts.user_claim.to_account_info(),
                authority: accounts.user.to_account_info(),
            },
        ),
        amount,
    )?;
    pay_from_vault(
        group,
        &mut accounts.vault,
        &accounts.user_collateral,
        &accounts.token_program,
        amount,
    )?;
    accounts.winning_mint.reload()?;
    require!(
        accounts.vault.amount >= accounts.winning_mint.supply,
        SorsError::SolvencyViolation
    );
    group.l[winner] = liability_after;

    emit!(Redeemed {
        group: group.key(),
        user: accounts.user.key(),
        amount
    });
    Ok(())
}

/// `winning_mint` is required for Resolved groups and must be omitted for Canceled groups.
#[derive(Accounts)]
pub struct LpExit<'info> {
    pub user: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    pub group: Account<'info, Group>,
    #[account(mut, associated_token::mint = config.test_mint, associated_token::authority = group, constraint = vault.mint == config.test_mint @ SorsError::InvalidMint)]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut, seeds = [LP_MINT_SEED, group.key().as_ref()], bump = group.lp_mint_bump)]
    pub lp_mint: Account<'info, Mint>,
    #[account(mut, associated_token::mint = lp_mint, associated_token::authority = user, constraint = user_lp.mint == lp_mint.key() @ SorsError::InvalidMint)]
    pub user_lp: Account<'info, TokenAccount>,
    #[account(mut, associated_token::mint = config.test_mint, associated_token::authority = user, constraint = user_collateral.mint == config.test_mint @ SorsError::InvalidMint)]
    pub user_collateral: Account<'info, TokenAccount>,
    pub winning_mint: Option<Account<'info, Mint>>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_lp_exit(ctx: Context<LpExit>, shares: u64, min_receipt: u64) -> Result<()> {
    let accounts = ctx.accounts;
    let group = &accounts.group;
    validate_group(group, ctx.remaining_accounts)?;
    validate_config(&accounts.config)?;
    let winning_supply = match group.status {
        GroupStatus::Resolved => {
            let mint = accounts
                .winning_mint
                .as_ref()
                .ok_or(SorsError::MalformedAccountList)?;
            let winner = usize::from(group.winner.ok_or(SorsError::InvalidIndex)?);
            require_keys_neq!(
                mint.key(),
                accounts.lp_mint.key(),
                SorsError::DuplicateAccount
            );
            require_keys_eq!(
                mint.key(),
                atom_mint_address(group, &group.key(), winner)?,
                SorsError::InvalidMint
            );
            validate_group_mint(mint, group.key())?;
            mint.supply
        }
        GroupStatus::Canceled => {
            require!(
                accounts.winning_mint.is_none(),
                SorsError::MalformedAccountList
            );
            0
        }
        _ => return err!(SorsError::InvalidStatus),
    };
    validate_amount(shares)?;
    validate_group_mint(&accounts.lp_mint, group.key())?;
    require!(shares <= accounts.lp_mint.supply, SorsError::InvalidAmount);
    require!(
        shares <= accounts.user_lp.amount,
        SorsError::InsufficientBalance
    );
    require!(
        accounts.vault.amount >= winning_supply,
        SorsError::SolvencyViolation
    );
    let payout = sors_math::quote_lp_exit(
        accounts.vault.amount,
        winning_supply,
        accounts.lp_mint.supply,
        shares,
    )
    .map_err(|_| error!(SorsError::ArithmeticOverflow))?;
    require!(payout != 0 || min_receipt == 0, SorsError::ZeroPayout);
    require!(payout >= min_receipt, SorsError::SlippageExceeded);

    token::burn(
        CpiContext::new(
            accounts.token_program.key(),
            Burn {
                mint: accounts.lp_mint.to_account_info(),
                from: accounts.user_lp.to_account_info(),
                authority: accounts.user.to_account_info(),
            },
        ),
        shares,
    )?;
    if payout != 0 {
        pay_from_vault(
            group,
            &mut accounts.vault,
            &accounts.user_collateral,
            &accounts.token_program,
            payout,
        )?;
    }
    require!(
        accounts.vault.amount >= winning_supply,
        SorsError::SolvencyViolation
    );
    emit!(LpExited {
        group: group.key(),
        user: accounts.user.key(),
        shares,
        payout
    });
    Ok(())
}

fn validate_group(group: &Account<Group>, remaining: &[AccountInfo]) -> Result<()> {
    require!(remaining.is_empty(), SorsError::MalformedAccountList);
    require!(group.version == STATE_VERSION, SorsError::InvalidAccount);
    require!(
        (MIN_ATOMS..=MAX_ATOMS).contains(&group.n()),
        SorsError::InvalidOutcomeCount
    );
    let key = Pubkey::create_program_address(
        &[
            GROUP_SEED,
            group.creator.as_ref(),
            &group.group_id.to_le_bytes(),
            &[group.bump],
        ],
        &crate::ID,
    )
    .map_err(|_| error!(SorsError::InvalidAccount))?;
    require_keys_eq!(key, group.key(), SorsError::InvalidAccount);
    Ok(())
}

fn validate_config(config: &Config) -> Result<()> {
    require!(config.version == STATE_VERSION, SorsError::InvalidAccount);
    let mint =
        Pubkey::create_program_address(&[TEST_MINT_SEED, &[config.test_mint_bump]], &crate::ID)
            .map_err(|_| error!(SorsError::InvalidMint))?;
    require_keys_eq!(mint, config.test_mint, SorsError::InvalidMint);
    Ok(())
}

fn validate_group_mint(mint: &Mint, group: Pubkey) -> Result<()> {
    require!(mint.decimals == TOKEN_DECIMALS, SorsError::InvalidMint);
    require!(
        mint.mint_authority == COption::Some(group) && mint.freeze_authority == COption::None,
        SorsError::InvalidAuthority
    );
    Ok(())
}

fn validate_amount(amount: u64) -> Result<()> {
    require!(
        (1..=MAX_QUANTITY).contains(&amount),
        SorsError::InvalidAmount
    );
    Ok(())
}

fn verify_scenario(
    group: &Account<Group>,
    price: u64,
    nonce: [u8; 32],
    siblings: &[[u8; 32]],
) -> Result<()> {
    require!(
        group.depth <= MAX_PROOF_DEPTH && group.leaf_index < (1u32 << group.depth),
        SorsError::InvalidCommitment
    );
    require!(
        siblings.len() == usize::from(group.depth),
        SorsError::InvalidProof
    );
    let mut hash = hashv(&[
        SCENARIO_LEAF_DOMAIN,
        group.key().as_ref(),
        &group.leaf_index.to_le_bytes(),
        &group.expiry.to_le_bytes(),
        &price.to_le_bytes(),
        &nonce,
    ])
    .to_bytes();
    for (level, sibling) in siblings.iter().enumerate() {
        let (left, right) = if group.leaf_index & (1 << level) == 0 {
            (&hash, sibling)
        } else {
            (sibling, &hash)
        };
        hash = hashv(&[SCENARIO_NODE_DOMAIN, left, right]).to_bytes();
    }
    require!(hash == group.root, SorsError::InvalidProof);
    Ok(())
}

fn pay_from_vault<'info>(
    group: &Account<'info, Group>,
    vault: &mut Account<'info, TokenAccount>,
    destination: &Account<'info, TokenAccount>,
    token_program: &Program<'info, Token>,
    payout: u64,
) -> Result<()> {
    require_keys_neq!(vault.key(), destination.key(), SorsError::DuplicateAccount);
    let seeds: &[&[u8]] = &[
        GROUP_SEED,
        group.creator.as_ref(),
        &group.group_id.to_le_bytes(),
        &[group.bump],
    ];
    token::transfer(
        CpiContext::new_with_signer(
            token_program.key(),
            Transfer {
                from: vault.to_account_info(),
                to: destination.to_account_info(),
                authority: group.to_account_info(),
            },
            &[seeds],
        ),
        payout,
    )?;
    vault.reload()
}
