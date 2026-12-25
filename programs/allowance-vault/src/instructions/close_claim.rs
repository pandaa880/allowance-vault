//! Closing a finished claim.

use anchor_lang::prelude::*;

use crate::{constants::*, error::VaultError, events::ClaimClosed, state::*};

/// Accounts for closing a claim. No role has to sign.
#[event_cpi]
#[derive(Accounts)]
pub struct CloseClaim<'info> {
    /// The claim's allowance.
    #[account(
        seeds = [ALLOWANCE_SEED, allowance.sender.as_ref(), &allowance.id.to_le_bytes()],
        bump = allowance.bumps.allowance,
    )]
    pub allowance: Box<Account<'info, Allowance>>,
    /// The claim's route.
    #[account(address = claim.route @ VaultError::WrongRoute)]
    pub route: Box<Account<'info, Route>>,
    /// The claim; its lamports go to the reserve that paid them.
    #[account(
        mut,
        seeds = [CLAIM_SEED, claim.allowance.as_ref(), &claim.number.to_le_bytes()],
        bump = claim.bump,
        has_one = allowance @ VaultError::WrongAllowance,
        close = rent_reserve,
    )]
    pub claim: Box<Account<'info, Claim>>,
    /// The allowance's rent reserve.
    #[account(
        mut,
        seeds = [RENT_SEED, allowance.key().as_ref()],
        bump = allowance.bumps.rent_reserve,
    )]
    pub rent_reserve: SystemAccount<'info>,
}

/// Closes a claim nothing can happen to any more. Its number stays used.
pub fn handle_close_claim(ctx: Context<CloseClaim>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    require_closable(&ctx.accounts.claim, &ctx.accounts.route, now)?;

    emit_cpi!(ClaimClosed {
        allowance: ctx.accounts.claim.allowance,
        claim: ctx.accounts.claim.key(),
        number: ctx.accounts.claim.number,
        state: ctx.accounts.claim.state,
        lamports: ctx.accounts.claim.to_account_info().lamports(),
        time: now,
    });
    Ok(())
}

fn require_closable(claim: &Claim, route: &Route, now: i64) -> Result<()> {
    match claim.state {
        ClaimState::Rejected
        | ClaimState::Cancelled
        | ClaimState::Expired
        | ClaimState::Refunded => Ok(()),
        // A wallet payment is final; a partner still owes an answer.
        ClaimState::Released if !route.kind.is_partner() => Ok(()),
        ClaimState::PartnerConfirmed => require_delay_over(claim.released_at, now),
        _ => err!(VaultError::WrongClaimState),
    }
}

/// A reversal can still be booked on a confirmed claim until the delay ends.
fn require_delay_over(released_at: Option<i64>, now: i64) -> Result<()> {
    let closable_at = released_at
        .and_then(|at| at.checked_add(CLOSE_DELAY_SECONDS))
        .ok_or(VaultError::MathOverflow)?;
    require!(now >= closable_at, VaultError::ClaimTooRecentToClose);
    Ok(())
}
