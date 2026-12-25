//! The partner's receipt.

use anchor_lang::prelude::*;

use crate::{
    claim_rules::require_attester, constants::*, error::VaultError, events::PayoutConfirmed,
    state::*,
};

/// Accounts for confirm payout.
#[event_cpi]
#[derive(Accounts)]
pub struct ConfirmPayout<'info> {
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

/// Records the receipt. Nothing changed since release can block it.
pub fn handle_confirm_payout(ctx: Context<ConfirmPayout>, receipt_hash: [u8; 32]) -> Result<()> {
    require_attester(&ctx.accounts.route, ctx.accounts.attester.key())?;
    require!(
        ctx.accounts.claim.state == ClaimState::Released,
        VaultError::WrongClaimState
    );
    ctx.accounts.claim.state = ClaimState::PartnerConfirmed;
    ctx.accounts.claim.receipt_hash = Some(receipt_hash);

    emit_cpi!(PayoutConfirmed {
        allowance: ctx.accounts.claim.allowance,
        claim: ctx.accounts.claim.key(),
        number: ctx.accounts.claim.number,
        receipt_hash,
        time: Clock::get()?.unix_timestamp,
    });
    Ok(())
}
