//! The guardian's signature on a claim above the threshold.

use anchor_lang::prelude::*;
use anchor_spl::token::{Mint, Token, TokenAccount};

use crate::{
    claim_rules::{require_not_paused, require_usable},
    constants::*,
    error::VaultError,
    events::ClaimApproved,
    release::{release, Release},
    state::*,
};

/// Accounts for approving a claim.
#[event_cpi]
#[derive(Accounts)]
pub struct ApproveClaim<'info> {
    /// The allowance's guardian.
    pub guardian: Signer<'info>,
    /// The level-2 pause; without it no claim moves.
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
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
    /// The allowance's vault.
    #[account(
        mut,
        seeds = [VAULT_SEED, allowance.key().as_ref()],
        bump = allowance.bumps.vault,
    )]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// The route's recorded destination.
    #[account(mut, address = route.destination @ VaultError::WrongDestination)]
    pub destination: Box<Account<'info, TokenAccount>>,
    /// The classic Token program.
    pub token_program: Program<'info, Token>,
}

/// Approves the claim as shown to the guardian; on a wallet route that releases it.
pub fn handle_approve_claim(
    ctx: Context<ApproveClaim>,
    amount: u64,
    route: Pubkey,
    biller_hash: [u8; 32],
) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let accounts = &ctx.accounts;
    let claim = &accounts.claim;
    require_not_paused(&accounts.allowance, &accounts.config, now)?;
    require!(
        accounts.allowance.guardian == Some(accounts.guardian.key()),
        VaultError::NotGuardian
    );
    require!(
        claim.state == ClaimState::Requested,
        VaultError::WrongClaimState
    );
    require_usable(&accounts.allowance, claim, &accounts.route, now)?;
    require!(
        claim.amount == amount && claim.route == route && claim.biller_hash == biller_hash,
        VaultError::ClaimTermsMismatch
    );
    if accounts.route.kind.is_partner() {
        return approve(ctx, now);
    }
    release(
        Release {
            event_authority: ctx.accounts.event_authority.to_account_info(),
            claim_address: ctx.accounts.claim.key(),
            claim: &mut ctx.accounts.claim,
            allowance: &mut ctx.accounts.allowance,
            mint: &ctx.accounts.mint,
            vault: &ctx.accounts.vault,
            destination: &ctx.accounts.destination,
            token_program: &ctx.accounts.token_program,
        },
        now,
    )
}

/// Gives the partner a fresh lifetime to capture in.
fn approve(ctx: Context<ApproveClaim>, now: i64) -> Result<()> {
    let claim = &mut ctx.accounts.claim;
    claim.state = ClaimState::Approved;
    claim.expires_at = now
        .checked_add(CLAIM_LIFETIME_SECONDS)
        .ok_or(VaultError::MathOverflow)?;

    emit_cpi!(ClaimApproved {
        allowance: ctx.accounts.claim.allowance,
        claim: ctx.accounts.claim.key(),
        number: ctx.accounts.claim.number,
        route: ctx.accounts.claim.route,
        amount: ctx.accounts.claim.amount,
        biller_hash: ctx.accounts.claim.biller_hash,
        rules_version: ctx.accounts.claim.rules_version,
        expires_at: ctx.accounts.claim.expires_at,
        time: now,
    });
    Ok(())
}
