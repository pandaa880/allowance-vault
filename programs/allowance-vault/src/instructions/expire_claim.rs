//! Clearing a claim that ran out of time.

use anchor_lang::prelude::*;

use crate::{
    claim_rules::end_pending, constants::*, error::VaultError, events::ClaimExpired, state::*,
};

/// Accounts for expiring a claim. No role has to sign.
#[event_cpi]
#[derive(Accounts)]
pub struct ExpireClaim<'info> {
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

/// Expires a pending claim from its expiry on, so silence never holds the slot.
pub fn handle_expire_claim(ctx: Context<ExpireClaim>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    require!(
        ctx.accounts.claim.state.is_pending(),
        VaultError::WrongClaimState
    );
    require!(
        now >= ctx.accounts.claim.expires_at,
        VaultError::ClaimNotExpired
    );
    end_pending(
        &mut ctx.accounts.allowance,
        &mut ctx.accounts.claim,
        ClaimState::Expired,
        now,
    )?;

    emit_cpi!(ClaimExpired {
        allowance: ctx.accounts.claim.allowance,
        claim: ctx.accounts.claim.key(),
        number: ctx.accounts.claim.number,
        amount: ctx.accounts.claim.amount,
        time: now,
    });
    Ok(())
}
