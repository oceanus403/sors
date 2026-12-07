//! Complete-set split/merge and quadratic AMM buy/sell.
//!
//! Remaining accounts: `(atom_mint_i, user_atom_ata_i)` for every selected atom in ascending
//! index order (all `n` atoms for split/merge). Both writable.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Burn, MintTo, Token, TokenAccount, Transfer};
use sors_math::{quote_trade, MathError, Side};

use crate::constants::*;
use crate::errors::SorsError;
use crate::events::{SetMerged, SetSplit, Traded};
use crate::state::{Config, Group, GroupStatus};
use crate::validation::{
    check_ata, check_atom_mint, chunk_remaining, read_mint, require_distinct_writable,
    validate_trade_mask,
};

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

pub fn handle_split<'info>(ctx: Context<'info, Trade<'info>>, amount: u64) -> Result<()> {
    execute(ctx, amount, Side::Buy, None)
}

pub fn handle_merge<'info>(ctx: Context<'info, Trade<'info>>, amount: u64) -> Result<()> {
    execute(ctx, amount, Side::Sell, None)
}

pub fn handle_buy<'info>(
    ctx: Context<'info, Trade<'info>>,
    mask: u16,
    amount: u64,
    max_payment: u64,
) -> Result<()> {
    execute(ctx, amount, Side::Buy, Some((mask, max_payment)))
}

pub fn handle_sell<'info>(
    ctx: Context<'info, Trade<'info>>,
    mask: u16,
    amount: u64,
    min_receipt: u64,
) -> Result<()> {
    execute(ctx, amount, Side::Sell, Some((mask, min_receipt)))
}

fn execute<'info>(
    ctx: Context<'info, Trade<'info>>,
    amount: u64,
    side: Side,
    amm: Option<(u16, u64)>,
) -> Result<()> {
    let accounts = ctx.accounts;
    let group = &accounts.group;
    let group_key = group.key();
    let user = accounts.user.key();
    let n = group.n();
    require!(
        (MIN_ATOMS..=MAX_ATOMS).contains(&n),
        SorsError::InvalidOutcomeCount
    );
    let group_id = group.group_id.to_le_bytes();
    let bump = [group.bump];
    let group_seeds = &[GROUP_SEED, group.creator.as_ref(), &group_id, &bump];
    let group_address = Pubkey::create_program_address(group_seeds, &crate::ID)
        .map_err(|_| error!(SorsError::InvalidAccount))?;
    require_keys_eq!(group_key, group_address, SorsError::InvalidAccount);

    let status = group.effective_status(Clock::get()?.unix_timestamp);
    if group.status == GroupStatus::Open && status == GroupStatus::Frozen {
        return err!(SorsError::Expired);
    }
    require!(status == GroupStatus::Open, SorsError::InvalidStatus);
    require!(
        (1..=MAX_QUANTITY).contains(&amount),
        SorsError::InvalidAmount
    );
    let mask = match amm {
        Some((mask, limit)) => {
            validate_trade_mask(mask, n)?;
            require!(limit > 0, SorsError::InvalidAmount);
            mask
        }
        None => group.all_mask(),
    };
    require_keys_eq!(
        accounts.vault.mint,
        accounts.config.test_mint,
        SorsError::InvalidMint
    );
    require_keys_eq!(
        accounts.user_collateral.mint,
        accounts.config.test_mint,
        SorsError::InvalidMint
    );
    require!(
        accounts.vault.amount >= group.max_liability(),
        SorsError::SolvencyViolation
    );

    let legs = chunk_remaining(ctx.remaining_accounts, mask, 2)?;
    let fixed = accounts.to_account_infos();
    let all_accounts = fixed
        .iter()
        .chain(ctx.remaining_accounts)
        .collect::<Vec<_>>();
    require_distinct_writable(&all_accounts)?;
    for &(i, leg) in &legs {
        require!(
            leg[0].is_writable && leg[1].is_writable,
            SorsError::MalformedAccountList
        );
        check_atom_mint(&leg[0], group, &group_key, i)?;
        let mint = read_mint(&leg[0])?;
        require!(mint.decimals == TOKEN_DECIMALS, SorsError::InvalidMint);
        require!(
            mint.mint_authority == Some(group_key).into() && mint.freeze_authority.is_none(),
            SorsError::InvalidAuthority
        );
        require!(mint.supply <= group.l[i], SorsError::LiabilityBound);
        let atom = check_ata(&leg[1], &user, leg[0].key)?;
        if side == Side::Sell {
            require!(atom.amount >= amount, SorsError::InsufficientBalance);
        }
    }

    let (q_next, l_next, cash, event) = if let Some((_, limit)) = amm {
        let quote = quote_trade(
            &group.q[..n],
            &group.l[..n],
            group.b,
            group.fee_bps,
            mask,
            amount,
            side,
        )
        .map_err(map_math_error)?;
        match side {
            Side::Buy => require!(quote.cash <= limit, SorsError::SlippageExceeded),
            Side::Sell => require!(quote.cash >= limit, SorsError::SlippageExceeded),
        }
        let gross =
            i64::try_from(quote.gross).map_err(|_| error!(SorsError::ArithmeticOverflow))?;
        (
            quote.q_next,
            quote.l_next,
            quote.cash,
            Some(Traded {
                group: group_key,
                trader: user,
                is_buy: side == Side::Buy,
                mask,
                amount,
                gross,
                fee: quote.fee,
                cash: quote.cash,
            }),
        )
    } else {
        let mut l_next = group.l;
        for liability in &mut l_next[..n] {
            *liability = match side {
                Side::Buy => liability.checked_add(amount),
                Side::Sell => liability.checked_sub(amount),
            }
            .filter(|&l| l <= MAX_QUANTITY)
            .ok_or(SorsError::LiabilityBound)?;
        }
        (group.q, l_next, amount, None)
    };

    let signer_seeds: &[&[&[u8]]] = &[group_seeds];
    let user_authority = accounts.user.to_account_info();
    let group_authority = group.to_account_info();
    let collateral = accounts.user_collateral.to_account_info();
    let vault = accounts.vault.to_account_info();
    match side {
        Side::Buy => {
            require!(
                accounts.user_collateral.amount >= cash,
                SorsError::InsufficientBalance
            );
            token::transfer(
                CpiContext::new(
                    token::ID,
                    Transfer {
                        from: collateral,
                        to: vault,
                        authority: user_authority,
                    },
                ),
                cash,
            )?;
            for (_, leg) in legs {
                token::mint_to(
                    CpiContext::new_with_signer(
                        token::ID,
                        MintTo {
                            mint: leg[0].clone(),
                            to: leg[1].clone(),
                            authority: group_authority.clone(),
                        },
                        signer_seeds,
                    ),
                    amount,
                )?;
            }
        }
        Side::Sell => {
            require!(
                accounts.vault.amount >= cash,
                SorsError::InsufficientReserve
            );
            for (_, leg) in legs {
                token::burn(
                    CpiContext::new(
                        token::ID,
                        Burn {
                            mint: leg[0].clone(),
                            from: leg[1].clone(),
                            authority: user_authority.clone(),
                        },
                    ),
                    amount,
                )?;
            }
            token::transfer(
                CpiContext::new_with_signer(
                    token::ID,
                    Transfer {
                        from: vault,
                        to: collateral,
                        authority: group_authority,
                    },
                    signer_seeds,
                ),
                cash,
            )?;
        }
    }

    accounts.group.q = q_next;
    accounts.group.l = l_next;
    accounts.vault.reload()?;
    require!(
        accounts.vault.amount >= accounts.group.max_liability(),
        SorsError::SolvencyViolation
    );
    match event {
        Some(traded) => emit!(traded),
        None if side == Side::Buy => emit!(SetSplit {
            group: group_key,
            user,
            amount
        }),
        None => emit!(SetMerged {
            group: group_key,
            user,
            amount
        }),
    }
    Ok(())
}

fn map_math_error(err: MathError) -> Error {
    match err {
        MathError::Overflow => SorsError::ArithmeticOverflow,
        MathError::InvalidOutcomeCount => SorsError::InvalidOutcomeCount,
        MathError::InvalidLiquidity => SorsError::InvalidLiquidity,
        MathError::InvalidQuantity | MathError::InvalidAmount => SorsError::InvalidAmount,
        MathError::InvalidMask => SorsError::InvalidMask,
        MathError::InvalidFee => SorsError::InvalidFee,
        MathError::InvalidStrikes => SorsError::InvalidStrikes,
        MathError::ZeroQuote => SorsError::ZeroQuote,
        MathError::ZeroPayout => SorsError::ZeroPayout,
        MathError::LiabilityBound => SorsError::LiabilityBound,
        MathError::InsufficientReserve => SorsError::InsufficientReserve,
    }
    .into()
}
