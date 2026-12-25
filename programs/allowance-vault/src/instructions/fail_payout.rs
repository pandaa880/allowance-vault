//! The partner reporting a failure.

use anchor_lang::prelude::*;

use crate::{
    claim_rules::require_attester, constants::*, error::VaultError, events::PayoutFailed, state::*,
};

/// Accounts for fail payout.
#[event_cpi]
#[derive(Accounts)]
pub struct FailPayout<'info> {
    /// The route's attester.
    pub attester: Signer<'info>,
    /// The claim's allowance. Only read: naming it lets a reader that follows the allowance find
    /// this transaction.
    #[account(address = claim.allowance @ VaultError::WrongAllowance)]
    pub allowance: Box<Account<'info, Allowance>>,
    /// The claim's route.
    #[account(address = claim.route @ VaultError::WrongRoute)]
    pub route: Box<Account<'info, Route>>,
    /// The claim.
    #[account(
        mut,
        seeds = [CLAIM_SEED, claim.allowance.as_ref(), &claim.number.to_le_bytes()],
        bump = claim.bump,
    )]
    pub claim: Box<Account<'info, Claim>>,
}

/// Records that the payout failed. Nothing changed since release can block it.
pub fn handle_fail_payout(ctx: Context<FailPayout>, reason: u16) -> Result<()> {
    require_attester(&ctx.accounts.route, ctx.accounts.attester.key())?;
    require!(
        ctx.accounts.claim.state == ClaimState::Released,
        VaultError::WrongClaimState
    );
    // No cap comes back: the USDC is still with the partner until it is refunded.
    ctx.accounts.claim.state = ClaimState::PayoutFailed;

    emit_cpi!(PayoutFailed {
        allowance: ctx.accounts.claim.allowance,
        claim: ctx.accounts.claim.key(),
        number: ctx.accounts.claim.number,
        reason,
        time: Clock::get()?.unix_timestamp,
    });
    Ok(())
}
