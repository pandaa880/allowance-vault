//! The one answer to who guards an allowance.

use anchor_lang::prelude::*;

use crate::{error::VaultError, state::Allowance};

/// The guardian who counts at `now`. A resigning one stops counting on the leave date, whether or
/// not anyone has called `finish_resignation` yet.
pub fn current_guardian(allowance: &Allowance, now: i64) -> Option<Pubkey> {
    match allowance.guardian_leave_at {
        Some(leave_at) if now >= leave_at => None,
        _ => allowance.guardian,
    }
}

/// # Errors
/// Fails unless `signer` is the guardian who counts at `now`.
pub fn require_guardian(allowance: &Allowance, signer: Pubkey, now: i64) -> Result<()> {
    require!(
        current_guardian(allowance, now) == Some(signer),
        VaultError::NotGuardian
    );
    Ok(())
}
