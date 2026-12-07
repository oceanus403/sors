//! Shared account validation for named and remaining accounts.
//!
//! Remaining-account layouts (ascending selected atom index, no gaps or extras):
//! - split / merge / buy / sell: `(atom_mint_i, user_atom_ata_i)`
//! - wrap / unwrap: `(atom_mint_i, user_atom_ata_i, wrapper_escrow_ata_i)`
//! - activate_wrapper: `(atom_mint_i, wrapper_escrow_ata_i)`

use anchor_lang::prelude::*;
use anchor_lang::solana_program::program_pack::Pack;
use anchor_spl::associated_token::get_associated_token_address;
use anchor_spl::token::spl_token;

use crate::constants::{ATOM_MINT_SEED, MAX_ATOMS};
use crate::errors::SorsError;
use crate::state::Group;

pub type SplTokenAccount = spl_token::state::Account;
pub type SplMint = spl_token::state::Mint;

/// Canonical legacy SPL Token associated token account address.
pub fn ata_address(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    get_associated_token_address(owner, mint)
}

/// Unpacks a legacy SPL Token account owned by the token program.
pub fn read_token_account(info: &AccountInfo) -> Result<SplTokenAccount> {
    require_keys_eq!(*info.owner, spl_token::ID, SorsError::InvalidTokenProgram);
    let data = info.try_borrow_data()?;
    SplTokenAccount::unpack(&data).map_err(|_| error!(SorsError::NotInitialized))
}

/// Unpacks a legacy SPL Token mint owned by the token program.
pub fn read_mint(info: &AccountInfo) -> Result<SplMint> {
    require_keys_eq!(*info.owner, spl_token::ID, SorsError::InvalidTokenProgram);
    let data = info.try_borrow_data()?;
    SplMint::unpack(&data).map_err(|_| error!(SorsError::NotInitialized))
}

/// Canonical atomic mint address for `index`, using the bump stored on the group.
pub fn atom_mint_address(group: &Group, group_key: &Pubkey, index: usize) -> Result<Pubkey> {
    require!(index < group.n(), SorsError::InvalidIndex);
    require!(
        group.atom_init_mask & (1 << index) != 0,
        SorsError::NotInitialized
    );
    let idx = [index as u8];
    let bump = [group.atom_mint_bumps[index]];
    Pubkey::create_program_address(
        &[ATOM_MINT_SEED, group_key.as_ref(), &idx, &bump],
        &crate::ID,
    )
    .map_err(|_| error!(SorsError::InvalidAccount))
}

/// Verifies `info` is the initialized canonical atomic mint `index` of the group.
pub fn check_atom_mint(
    info: &AccountInfo,
    group: &Group,
    group_key: &Pubkey,
    index: usize,
) -> Result<()> {
    require_keys_eq!(
        info.key(),
        atom_mint_address(group, group_key, index)?,
        SorsError::InvalidMint
    );
    require_keys_eq!(*info.owner, spl_token::ID, SorsError::InvalidTokenProgram);
    Ok(())
}

/// Verifies `info` is the canonical ATA of (`owner`, `mint`) and returns its state.
pub fn check_ata(info: &AccountInfo, owner: &Pubkey, mint: &Pubkey) -> Result<SplTokenAccount> {
    require_keys_eq!(
        info.key(),
        ata_address(owner, mint),
        SorsError::InvalidAccount
    );
    let account = read_token_account(info)?;
    require_keys_eq!(account.mint, *mint, SorsError::InvalidMint);
    require_keys_eq!(account.owner, *owner, SorsError::InvalidAuthority);
    Ok(account)
}

/// Validates a tradable mask: nonempty proper subset of the `n` active atoms.
pub fn validate_trade_mask(mask: u16, n: usize) -> Result<()> {
    let all = all_mask(n)?;
    require!(
        mask != 0 && mask & !all == 0 && mask != all,
        SorsError::InvalidMask
    );
    Ok(())
}

/// Validates a wrapper mask: at least two bits, within `n`, excluding ALL.
pub fn validate_wrapper_mask(mask: u16, n: usize) -> Result<()> {
    validate_trade_mask(mask, n)?;
    require!(mask.count_ones() >= 2, SorsError::InvalidMask);
    Ok(())
}

pub fn all_mask(n: usize) -> Result<u16> {
    require!((1..=MAX_ATOMS).contains(&n), SorsError::InvalidOutcomeCount);
    Ok(((1u32 << n) - 1) as u16)
}

/// Ascending atom indices selected by `mask`.
pub fn mask_indices(mask: u16) -> impl Iterator<Item = usize> {
    (0..16usize).filter(move |i| mask & (1 << i) != 0)
}

/// Splits `remaining` into one chunk of `stride` accounts per selected atom, in ascending
/// index order. Rejects missing or extra accounts.
pub fn chunk_remaining<'a, 'info>(
    remaining: &'a [AccountInfo<'info>],
    mask: u16,
    stride: usize,
) -> Result<Vec<(usize, &'a [AccountInfo<'info>])>> {
    let count = mask.count_ones() as usize;
    require!(
        stride > 0
            && remaining.len()
                == count
                    .checked_mul(stride)
                    .ok_or(SorsError::ArithmeticOverflow)?,
        SorsError::MalformedAccountList
    );
    Ok(mask_indices(mask)
        .zip(remaining.chunks_exact(stride))
        .collect())
}

/// Rejects any repeated key among accounts that are writable in the instruction.
pub fn require_distinct_writable(accounts: &[&AccountInfo]) -> Result<()> {
    for (i, a) in accounts.iter().enumerate() {
        if !a.is_writable {
            continue;
        }
        for b in &accounts[i + 1..] {
            require!(a.key != b.key, SorsError::DuplicateAccount);
        }
    }
    Ok(())
}

/// Rejects any repeated key among the given accounts, regardless of mutability.
pub fn require_distinct(accounts: &[&AccountInfo]) -> Result<()> {
    for (i, a) in accounts.iter().enumerate() {
        for b in &accounts[i + 1..] {
            require!(a.key != b.key, SorsError::DuplicateAccount);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trade_masks() {
        assert!(validate_trade_mask(0b0001, 4).is_ok());
        assert!(validate_trade_mask(0b0111, 4).is_ok());
        assert!(validate_trade_mask(0, 4).is_err());
        assert!(validate_trade_mask(0b1111, 4).is_err());
        assert!(validate_trade_mask(0b1_0000, 4).is_err());
        assert!(validate_trade_mask(0x7f, 8).is_ok());
        assert!(validate_trade_mask(0xff, 8).is_err());
    }

    #[test]
    fn wrapper_masks() {
        assert!(validate_wrapper_mask(0b0001, 4).is_err());
        assert!(validate_wrapper_mask(0b0011, 4).is_ok());
        assert!(validate_wrapper_mask(0b1111, 4).is_err());
    }

    #[test]
    fn indices_ascending() {
        assert_eq!(
            mask_indices(0b1010_0101).collect::<Vec<_>>(),
            vec![0, 2, 5, 7]
        );
    }
}
