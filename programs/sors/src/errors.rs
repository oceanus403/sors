use anchor_lang::prelude::*;

/// Stable program error codes. Append new variants only; never reorder.
#[error_code]
pub enum SorsError {
    #[msg("Group status does not permit this instruction")]
    InvalidStatus,
    #[msg("Group expiry has been reached")]
    Expired,
    #[msg("Group expiry has not been reached")]
    NotExpired,
    #[msg("Invalid expiry")]
    InvalidExpiry,
    #[msg("Invalid number of outcomes")]
    InvalidOutcomeCount,
    #[msg("Strikes must be positive and strictly increasing")]
    InvalidStrikes,
    #[msg("Liquidity parameter out of bounds")]
    InvalidLiquidity,
    #[msg("Fee out of bounds")]
    InvalidFee,
    #[msg("Invalid asset label")]
    InvalidAssetLabel,
    #[msg("Invalid scenario commitment parameters")]
    InvalidCommitment,
    #[msg("Invalid outcome index")]
    InvalidIndex,
    #[msg("Invalid mask")]
    InvalidMask,
    #[msg("Amount out of bounds")]
    InvalidAmount,
    #[msg("Arithmetic overflow or invalid conversion")]
    ArithmeticOverflow,
    #[msg("Account does not match the canonical address")]
    InvalidAccount,
    #[msg("Account owner or authority mismatch")]
    InvalidAuthority,
    #[msg("Unsupported token program")]
    InvalidTokenProgram,
    #[msg("Token mint mismatch")]
    InvalidMint,
    #[msg("Malformed account list")]
    MalformedAccountList,
    #[msg("Duplicate writable account")]
    DuplicateAccount,
    #[msg("Required account or mint not initialized")]
    NotInitialized,
    #[msg("Account already initialized")]
    AlreadyInitialized,
    #[msg("Wrapper is not active")]
    WrapperInactive,
    #[msg("Invalid scenario proof")]
    InvalidProof,
    #[msg("Insufficient token balance")]
    InsufficientBalance,
    #[msg("Insufficient collateral reserve")]
    InsufficientReserve,
    #[msg("Solvency check failed")]
    SolvencyViolation,
    #[msg("Liability bound exceeded")]
    LiabilityBound,
    #[msg("Slippage limit exceeded")]
    SlippageExceeded,
    #[msg("Quote is zero")]
    ZeroQuote,
    #[msg("Payout is zero")]
    ZeroPayout,
    #[msg("Group already resolved")]
    AlreadyResolved,
    #[msg("Claim is not the winning outcome")]
    NotWinningOutcome,
    #[msg("Instruction handler not yet available")]
    NotImplemented,
}
