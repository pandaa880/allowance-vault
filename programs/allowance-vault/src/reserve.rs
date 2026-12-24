//! The rules for how many lamports the rent reserve may hold.

use anchor_lang::prelude::*;

use crate::error::VaultError;

/// A reserve ends empty or rent-exempt. The runtime would refuse dust too, but without naming why.
///
/// # Errors
/// Fails for a balance above zero and below rent exemption.
pub fn require_allowed_balance(lamports: u64) -> Result<()> {
    require!(
        lamports == 0 || lamports >= Rent::get()?.minimum_balance(0),
        VaultError::ReserveNotRentExempt
    );
    Ok(())
}

/// Lamports to take from the reserve so that `due` is covered. A remainder too small to stay behind
/// goes along and comes back when the claim closes; otherwise one lamport from a stranger could
/// block the next claim.
///
/// # Errors
/// Fails if the reserve holds less than `due`.
pub fn amount_to_take(reserve: u64, due: u64) -> Result<u64> {
    let remaining = reserve
        .checked_sub(due)
        .ok_or(VaultError::InsufficientReserve)?;
    let can_stay = remaining >= Rent::get()?.minimum_balance(0);
    Ok(if can_stay { due } else { reserve })
}
