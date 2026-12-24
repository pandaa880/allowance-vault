//! Taking a pending claim back.

use anchor_lang::prelude::*;

use crate::{
    claim_rules::end_pending, constants::*, error::VaultError, events::ClaimCancelled, state::*,
};

/// Accounts for cancelling a claim.
#[event_cpi]
#[derive(Accounts)]
pub struct CancelClaim<'info> {
    /// The sender or the spender; anyone once the claim is under older rules.
    pub canceller: Signer<'info>,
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

/// Cancels a claim that has released nothing.
pub fn handle_cancel_claim(ctx: Context<CancelClaim>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let (allowance, claim) = (&ctx.accounts.allowance, &ctx.accounts.claim);
    let canceller = ctx.accounts.canceller.key();
    require!(claim.state.is_pending(), VaultError::WrongClaimState);
    // A dead claim only blocks the next one, so anyone may clear it.
    require!(
        claim.rules_version != allowance.rules_version
            || canceller == allowance.sender
            || allowance.spender == Some(canceller),
        VaultError::NotClaimant
    );
    end_pending(
        &mut ctx.accounts.allowance,
        &mut ctx.accounts.claim,
        ClaimState::Cancelled,
        now,
    )?;

    emit_cpi!(ClaimCancelled {
        allowance: ctx.accounts.claim.allowance,
        claim: ctx.accounts.claim.key(),
        number: ctx.accounts.claim.number,
        amount: ctx.accounts.claim.amount,
        canceller,
        time: now,
    });
    Ok(())
}
