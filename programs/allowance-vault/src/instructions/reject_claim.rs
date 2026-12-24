//! The guardian's no.

use anchor_lang::prelude::*;

use crate::{
    claim_rules::end_pending, constants::*, error::VaultError, events::ClaimRejected, state::*,
};

/// Accounts for rejecting a claim.
#[event_cpi]
#[derive(Accounts)]
pub struct RejectClaim<'info> {
    /// The allowance's guardian.
    pub guardian: Signer<'info>,
    /// The claim's allowance.
    #[account(
        mut,
        seeds = [ALLOWANCE_SEED, allowance.sender.as_ref(), &allowance.id.to_le_bytes()],
        bump = allowance.bumps.allowance,
    )]
    pub allowance: Box<Account<'info, Allowance>>,
    /// The claim.
    #[account(
        mut,
        seeds = [CLAIM_SEED, claim.allowance.as_ref(), &claim.number.to_le_bytes()],
        bump = claim.bump,
        has_one = allowance @ VaultError::WrongAllowance,
    )]
    pub claim: Box<Account<'info, Claim>>,
}

/// Refuses a waiting claim. A pause does not stop it, since it only keeps money in.
pub fn handle_reject_claim(ctx: Context<RejectClaim>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    require!(
        ctx.accounts.allowance.guardian == Some(ctx.accounts.guardian.key()),
        VaultError::NotGuardian
    );
    require!(
        ctx.accounts.claim.state == ClaimState::Requested,
        VaultError::WrongClaimState
    );
    end_pending(
        &mut ctx.accounts.allowance,
        &mut ctx.accounts.claim,
        ClaimState::Rejected,
        now,
    )?;

    emit_cpi!(ClaimRejected {
        allowance: ctx.accounts.claim.allowance,
        claim: ctx.accounts.claim.key(),
        number: ctx.accounts.claim.number,
        amount: ctx.accounts.claim.amount,
        time: now,
    });
    Ok(())
}
