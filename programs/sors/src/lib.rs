//! Sors: deterministic combinatorial prediction market program (Solana localnet/Devnet).

pub mod constants;
pub mod errors;
pub mod events;
pub mod instructions;
pub mod state;
pub mod validation;

use anchor_lang::prelude::*;

pub use constants::*;
pub use errors::SorsError;
pub use events::*;
pub use instructions::*;
pub use state::*;

declare_id!("3UvifWcp8kiLD2ms8sojVax28GZeYTR5xPfehmiuE6M7");

#[program]
pub mod sors {
    use super::*;

    pub fn initialize_config(ctx: Context<InitializeConfig>) -> Result<()> {
        funding::handle_initialize_config(ctx)
    }

    pub fn faucet(ctx: Context<Faucet>, amount: u64) -> Result<()> {
        funding::handle_faucet(ctx, amount)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn initialize_group(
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
        funding::handle_initialize_group(
            ctx,
            group_id,
            asset_label,
            expiry,
            strikes,
            b,
            fee_bps,
            root,
            depth,
            leaf_index,
        )
    }

    pub fn initialize_atom(ctx: Context<InitializeAtom>, index: u8) -> Result<()> {
        funding::handle_initialize_atom(ctx, index)
    }

    pub fn lp_deposit(ctx: Context<LpFunding>, amount: u64) -> Result<()> {
        funding::handle_lp_deposit(ctx, amount)
    }

    pub fn lp_withdraw_funding(
        ctx: Context<LpFunding>,
        shares: u64,
        min_receipt: u64,
    ) -> Result<()> {
        funding::handle_lp_withdraw_funding(ctx, shares, min_receipt)
    }

    pub fn open_group(ctx: Context<OpenGroup>) -> Result<()> {
        funding::handle_open_group(ctx)
    }

    pub fn cancel_group(ctx: Context<CancelGroup>) -> Result<()> {
        funding::handle_cancel_group(ctx)
    }

    pub fn split<'info>(ctx: Context<'info, Trade<'info>>, amount: u64) -> Result<()> {
        trading::handle_split(ctx, amount)
    }

    pub fn merge<'info>(ctx: Context<'info, Trade<'info>>, amount: u64) -> Result<()> {
        trading::handle_merge(ctx, amount)
    }

    pub fn buy<'info>(
        ctx: Context<'info, Trade<'info>>,
        mask: u16,
        amount: u64,
        max_payment: u64,
    ) -> Result<()> {
        trading::handle_buy(ctx, mask, amount, max_payment)
    }

    pub fn sell<'info>(
        ctx: Context<'info, Trade<'info>>,
        mask: u16,
        amount: u64,
        min_receipt: u64,
    ) -> Result<()> {
        trading::handle_sell(ctx, mask, amount, min_receipt)
    }

    pub fn initialize_wrapper(ctx: Context<InitializeWrapper>, mask: u16) -> Result<()> {
        wrappers::handle_initialize_wrapper(ctx, mask)
    }

    pub fn initialize_wrapper_escrow(
        ctx: Context<InitializeWrapperEscrow>,
        index: u8,
    ) -> Result<()> {
        wrappers::handle_initialize_wrapper_escrow(ctx, index)
    }

    pub fn activate_wrapper(ctx: Context<ActivateWrapper>) -> Result<()> {
        wrappers::handle_activate_wrapper(ctx)
    }

    pub fn wrap<'info>(ctx: Context<'info, WrapClaims<'info>>, amount: u64) -> Result<()> {
        wrappers::handle_wrap(ctx, amount)
    }

    pub fn unwrap<'info>(ctx: Context<'info, WrapClaims<'info>>, amount: u64) -> Result<()> {
        wrappers::handle_unwrap(ctx, amount)
    }

    pub fn freeze(ctx: Context<FreezeGroup>) -> Result<()> {
        settlement::handle_freeze(ctx)
    }

    pub fn resolve(
        ctx: Context<Resolve>,
        price: u64,
        nonce: [u8; 32],
        siblings: Vec<[u8; 32]>,
    ) -> Result<()> {
        settlement::handle_resolve(ctx, price, nonce, siblings)
    }

    pub fn redeem(ctx: Context<Redeem>, amount: u64) -> Result<()> {
        settlement::handle_redeem(ctx, amount)
    }

    pub fn lp_exit(ctx: Context<LpExit>, shares: u64, min_receipt: u64) -> Result<()> {
        settlement::handle_lp_exit(ctx, shares, min_receipt)
    }
}
