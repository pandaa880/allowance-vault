//! The one way a claim's USDC leaves the vault.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, TransferChecked};

use crate::{error::VaultError, events::ClaimReleased, state::*};

/// Accounts of the instruction that releases, already validated by it.
pub struct Release<'a, 'info> {
    /// Signs the event's self-call.
    pub event_authority: AccountInfo<'info>,
    /// The vault's authority.
    pub allowance: &'a mut Account<'info, Allowance>,
    /// The claim's address.
    pub claim_address: Pubkey,
    /// The claim being paid.
    pub claim: &'a mut Claim,
    /// The allowance's mint.
    pub mint: &'a Account<'info, Mint>,
    /// The allowance's vault.
    pub vault: &'a Account<'info, TokenAccount>,
    /// The destination recorded on the claim's route.
    pub destination: &'a Account<'info, TokenAccount>,
    /// The classic Token program.
    pub token_program: &'a Program<'info, Token>,
}

// `emit_cpi!` reads `ctx.accounts.event_authority`; these let it run here for every caller.
struct EmitAccounts<'info> {
    event_authority: AccountInfo<'info>,
}

struct EmitContext<'info> {
    accounts: EmitAccounts<'info>,
}

/// Records the claim as released, pays it and says so.
///
/// # Errors
/// Fails if tracked funds do not cover the claim, or the transfer fails.
pub fn release(accounts: Release, now: i64) -> Result<()> {
    record(accounts.allowance, accounts.claim, now)?;
    transfer_to_route(&accounts)?;

    let ctx = EmitContext {
        accounts: EmitAccounts {
            event_authority: accounts.event_authority,
        },
    };
    emit_cpi!(ClaimReleased {
        allowance: accounts.allowance.key(),
        claim: accounts.claim_address,
        number: accounts.claim.number,
        route: accounts.claim.route,
        destination: accounts.destination.key(),
        amount: accounts.claim.amount,
        tracked_funds: accounts.allowance.tracked_funds,
        time: now,
    });
    Ok(())
}

fn record(allowance: &mut Allowance, claim: &mut Claim, now: i64) -> Result<()> {
    allowance.tracked_funds = allowance
        .tracked_funds
        .checked_sub(claim.amount)
        .ok_or(VaultError::InsufficientTrackedFunds)?;
    allowance.pending_claim = None;
    claim.state = ClaimState::Released;
    claim.released_at = Some(now);
    Ok(())
}

fn transfer_to_route(accounts: &Release) -> Result<()> {
    let id = accounts.allowance.id.to_le_bytes();
    let seeds = accounts.allowance.signer_seeds(&id);
    let transfer = TransferChecked {
        from: accounts.vault.to_account_info(),
        mint: accounts.mint.to_account_info(),
        to: accounts.destination.to_account_info(),
        authority: accounts.allowance.to_account_info(),
    };
    token::transfer_checked(
        CpiContext::new_with_signer(accounts.token_program.key(), transfer, &[&seeds]),
        accounts.claim.amount,
        accounts.mint.decimals,
    )
}
