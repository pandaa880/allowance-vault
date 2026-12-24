//! Rules shared by the claim instructions, so each exists once.

use anchor_lang::prelude::*;

use crate::{error::VaultError, period::period_index, state::*};

/// Both pauses stop request, approve and capture, and nothing else.
///
/// # Errors
/// Fails while either pause is on.
pub fn require_not_paused(allowance: &Allowance, config: &Config, now: i64) -> Result<()> {
    require!(!allowance.paused, VaultError::AllowancePaused);
    require!(now >= config.paused_until, VaultError::ProgramPaused);
    Ok(())
}

/// What a claim still has to satisfy when it is approved or captured.
///
/// # Errors
/// Fails under older rules, from the expiry on, and on a disabled route.
pub fn require_usable(allowance: &Allowance, claim: &Claim, route: &Route, now: i64) -> Result<()> {
    require!(
        claim.rules_version == allowance.rules_version,
        VaultError::RulesChanged
    );
    require!(now < claim.expires_at, VaultError::ClaimExpired);
    require!(route.active, VaultError::RouteInactive);
    Ok(())
}

/// Only the route's attester acts for a partner, and a wallet route has no partner.
///
/// # Errors
/// Fails on a wallet route and for any other signer.
pub fn require_attester(route: &Route, signer: Pubkey) -> Result<()> {
    require!(route.kind.is_partner(), VaultError::NotPartnerRoute);
    require!(route.attester == Some(signer), VaultError::NotAttester);
    Ok(())
}

/// Counts `amount` against the current period's cap and returns that period. The only place that
/// starts a new period.
///
/// # Errors
/// Fails if the amount does not fit what is left of the cap.
pub fn charge_cap(allowance: &mut Allowance, amount: u64, now: i64) -> Result<u64> {
    let current = current_period(allowance, now)?;
    if current > allowance.period_index {
        allowance.period_index = current;
        allowance.period_used = 0;
    }
    allowance.period_used = allowance
        .period_used
        .checked_add(amount)
        .filter(|used| *used <= allowance.cap)
        .ok_or(VaultError::CapExceeded)?;
    Ok(current)
}

/// Returns a claim's amount to the cap, but only within the period it was counted in: a later
/// period never counted it, so taking it off there would raise that period's cap.
///
/// # Errors
/// Fails if the period's usage is below the claim's amount.
pub fn give_back(allowance: &mut Allowance, claim: &Claim, now: i64) -> Result<()> {
    let current = current_period(allowance, now)?;
    if claim.period_index == current && allowance.period_index == current {
        allowance.period_used = allowance
            .period_used
            .checked_sub(claim.amount)
            .ok_or(VaultError::MathOverflow)?;
    }
    Ok(())
}

/// Ends a pending claim that released nothing: frees the slot and gives the cap back.
///
/// # Errors
/// Fails as [`give_back`] does.
pub fn end_pending(
    allowance: &mut Allowance,
    claim: &mut Claim,
    state: ClaimState,
    now: i64,
) -> Result<()> {
    require!(
        allowance.pending_claim.map(|pending| pending.number) == Some(claim.number),
        VaultError::WrongClaimState
    );
    claim.state = state;
    allowance.pending_claim = None;
    give_back(allowance, claim, now)
}

/// The current period, never earlier than one already used: the cluster's clock may step back a
/// little, and returning to the last period would empty its count and allow the cap twice.
fn current_period(allowance: &Allowance, now: i64) -> Result<u64> {
    let index = period_index(now, allowance.period_anchor, allowance.period_length)?;
    Ok(index.max(allowance.period_index))
}
