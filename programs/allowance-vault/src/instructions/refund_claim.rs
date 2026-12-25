//! The partner returning a released claim's USDC.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, TransferChecked};

use crate::{
    claim_rules::{give_back, require_attester},
    constants::*,
    error::VaultError,
    events::ClaimRefunded,
    state::*,
};

/// Accounts for refunding a claim.
#[event_cpi]
#[derive(Accounts)]
pub struct RefundClaim<'info> {
    /// The route's attester, who also owns the source tokens.
    pub attester: Signer<'info>,
    /// The claim's allowance.
    #[account(
        mut,
        seeds = [ALLOWANCE_SEED, allowance.sender.as_ref(), &allowance.id.to_le_bytes()],
        bump = allowance.bumps.allowance,
    )]
    pub allowance: Box<Account<'info, Allowance>>,
    /// The claim's route.
    #[account(address = claim.route @ VaultError::WrongRoute)]
    pub route: Box<Account<'info, Route>>,
    /// The claim.
    #[account(
        mut,
        seeds = [CLAIM_SEED, claim.allowance.as_ref(), &claim.number.to_le_bytes()],
        bump = claim.bump,
        has_one = allowance @ VaultError::WrongAllowance,
    )]
    pub claim: Box<Account<'info, Claim>>,
    /// The allowance's mint.
    #[account(address = allowance.mint @ VaultError::WrongMint)]
    pub mint: Box<Account<'info, Mint>>,
    /// The attester's own token account. A delegation to the attester is not enough.
    #[account(
        mut,
        constraint = source.mint == allowance.mint @ VaultError::WrongMint,
        constraint = source.owner == attester.key() @ VaultError::RefundSourceNotAttesters,
    )]
    pub source: Box<Account<'info, TokenAccount>>,
    /// The allowance's vault.
    #[account(
        mut,
        seeds = [VAULT_SEED, allowance.key().as_ref()],
        bump = allowance.bumps.vault,
    )]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// The classic Token program.
    pub token_program: Program<'info, Token>,
}

/// Takes the exact amount back into the vault, once, whatever happened since to the route, the
/// rules or the pauses.
pub fn handle_refund_claim(ctx: Context<RefundClaim>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    require_attester(&ctx.accounts.route, ctx.accounts.attester.key())?;
    require!(
        matches!(
            ctx.accounts.claim.state,
            ClaimState::Released | ClaimState::PayoutFailed | ClaimState::PartnerConfirmed
        ),
        VaultError::WrongClaimState
    );
    ctx.accounts.claim.state = ClaimState::Refunded;
    transfer_to_vault(ctx.accounts)?;

    let amount = ctx.accounts.claim.amount;
    let allowance = &mut ctx.accounts.allowance;
    allowance.tracked_funds = allowance
        .tracked_funds
        .checked_add(amount)
        .ok_or(VaultError::MathOverflow)?;
    give_back(allowance, &ctx.accounts.claim, now)?;

    emit_cpi!(ClaimRefunded {
        allowance: ctx.accounts.claim.allowance,
        claim: ctx.accounts.claim.key(),
        number: ctx.accounts.claim.number,
        amount,
        tracked_funds: ctx.accounts.allowance.tracked_funds,
        time: now,
    });
    Ok(())
}

/// The classic Token program moves exactly what it is asked to, so the claim's amount arrives.
fn transfer_to_vault(accounts: &RefundClaim) -> Result<()> {
    let transfer = TransferChecked {
        from: accounts.source.to_account_info(),
        mint: accounts.mint.to_account_info(),
        to: accounts.vault.to_account_info(),
        authority: accounts.attester.to_account_info(),
    };
    token::transfer_checked(
        CpiContext::new(accounts.token_program.key(), transfer),
        accounts.claim.amount,
        accounts.mint.decimals,
    )
}
