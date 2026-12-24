//! The partner taking an approved claim's USDC.

use anchor_lang::prelude::*;
use anchor_spl::token::{Mint, Token, TokenAccount};

use crate::{
    claim_rules::{require_attester, require_not_paused, require_usable},
    constants::*,
    error::VaultError,
    release::{release, Release},
    state::*,
};

/// Accounts for capturing a claim.
#[event_cpi]
#[derive(Accounts)]
pub struct CaptureClaim<'info> {
    /// The route's attester.
    pub attester: Signer<'info>,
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

/// Pays an approved claim, for exactly its amount, to the route's destination.
pub fn handle_capture_claim(ctx: Context<CaptureClaim>, amount: u64) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let accounts = &ctx.accounts;
    require_not_paused(&accounts.allowance, &accounts.config, now)?;
    require_attester(&accounts.route, accounts.attester.key())?;
    require!(
        accounts.claim.state == ClaimState::Approved,
        VaultError::WrongClaimState
    );
    require_usable(&accounts.allowance, &accounts.claim, &accounts.route, now)?;
    require!(
        amount == accounts.claim.amount,
        VaultError::ClaimAmountMismatch
    );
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
