use anchor_lang::prelude::*;

#[event]
pub struct GroupCreated {
    pub group: Pubkey,
    pub creator: Pubkey,
    pub group_id: u64,
    pub n: u8,
    pub expiry: i64,
    pub b: u64,
    pub fee_bps: u16,
}

#[event]
pub struct GroupOpened {
    pub group: Pubkey,
    pub vault_amount: u64,
    pub lp_supply: u64,
}

#[event]
pub struct GroupCanceled {
    pub group: Pubkey,
}

#[event]
pub struct GroupFrozen {
    pub group: Pubkey,
}

#[event]
pub struct LpDeposited {
    pub group: Pubkey,
    pub user: Pubkey,
    pub amount: u64,
}

#[event]
pub struct LpWithdrawn {
    pub group: Pubkey,
    pub user: Pubkey,
    pub shares: u64,
    pub amount: u64,
}

#[event]
pub struct LpExited {
    pub group: Pubkey,
    pub user: Pubkey,
    pub shares: u64,
    pub payout: u64,
}

#[event]
pub struct SetSplit {
    pub group: Pubkey,
    pub user: Pubkey,
    pub amount: u64,
}

#[event]
pub struct SetMerged {
    pub group: Pubkey,
    pub user: Pubkey,
    pub amount: u64,
}

/// Emitted by buy and sell. `gross` is the signed potential difference (positive for buys);
/// `cash` is the collateral paid by (buy) or to (sell) the trader, including the fee.
#[event]
pub struct Traded {
    pub group: Pubkey,
    pub trader: Pubkey,
    pub is_buy: bool,
    pub mask: u16,
    pub amount: u64,
    pub gross: i64,
    pub fee: u64,
    pub cash: u64,
}

#[event]
pub struct WrapperInitialized {
    pub group: Pubkey,
    pub wrapper: Pubkey,
    pub mask: u16,
}

#[event]
pub struct WrapperActivated {
    pub group: Pubkey,
    pub wrapper: Pubkey,
    pub mask: u16,
}

#[event]
pub struct Wrapped {
    pub group: Pubkey,
    pub wrapper: Pubkey,
    pub user: Pubkey,
    pub amount: u64,
}

#[event]
pub struct Unwrapped {
    pub group: Pubkey,
    pub wrapper: Pubkey,
    pub user: Pubkey,
    pub amount: u64,
}

#[event]
pub struct GroupResolved {
    pub group: Pubkey,
    pub price: u64,
    pub winner: u8,
}

#[event]
pub struct Redeemed {
    pub group: Pubkey,
    pub user: Pubkey,
    pub amount: u64,
}
