//! The one rule for how many lamports the rent reserve may hold.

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
