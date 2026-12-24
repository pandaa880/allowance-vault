//! Asking for money.

use anchor_lang::{
    prelude::*,
    system_program::{self, Allocate, Assign, CreateAccount, Transfer},
};
use anchor_spl::token::{Mint, Token, TokenAccount};

use crate::{
    claim_rules::{charge_cap, require_not_paused},
    constants::*,
    error::VaultError,
    events::{ClaimApproved, ClaimRequested},
    release::{release, Release},
    reserve,
    state::*,
};

/// Accounts for requesting a claim.
#[event_cpi]
#[derive(Accounts)]
#[instruction(number: u64)]
pub struct RequestClaim<'info> {
    /// The spender or the sender. Needs no SOL.
    pub requester: Signer<'info>,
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
    /// The route to pay on.
    #[account(
        seeds = [ROUTE_SEED, allowance.key().as_ref(), &[route.number]],
        bump = route.bump,
    )]
    pub route: Box<Account<'info, Route>>,
    /// CHECK: the address is fixed by the seeds; the handler creates it after the number check.
    #[account(
        mut,
        seeds = [CLAIM_SEED, allowance.key().as_ref(), &number.to_le_bytes()],
        bump
    )]
    pub claim: UncheckedAccount<'info>,
    /// Pays the claim's rent.
    #[account(
        mut,
        seeds = [RENT_SEED, allowance.key().as_ref()],
        bump = allowance.bumps.rent_reserve,
    )]
    pub rent_reserve: SystemAccount<'info>,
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
    /// The System program.
    pub system_program: Program<'info, System>,
}

/// Checks the rules, sets the amount aside and, up to the threshold, approves or releases.
pub fn handle_request_claim(
    ctx: Context<RequestClaim>,
    number: u64,
    amount: u64,
    biller_hash: [u8; 32],
) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let accounts = &ctx.accounts;
    require_not_paused(&accounts.allowance, &accounts.config, now)?;
    require_claimant(&accounts.allowance, accounts.requester.key())?;
    require!(
        accounts.allowance.pending_claim.is_none(),
        VaultError::ClaimPending
    );
    require!(accounts.route.active, VaultError::RouteInactive);
    require!(amount > 0, VaultError::ZeroAmount);

    let period_index = charge_cap(&mut ctx.accounts.allowance, amount, now)?;
    let allowance = &ctx.accounts.allowance;
    require!(
        amount <= allowance.tracked_funds,
        VaultError::InsufficientTrackedFunds
    );
    let needs_guardian = amount > allowance.threshold;
    require!(
        !needs_guardian || allowance.guardian.is_some(),
        VaultError::GuardianRequired
    );
    require!(
        number == allowance.next_claim,
        VaultError::ClaimNumberMismatch
    );
    create_claim_account(ctx.accounts, number, ctx.bumps.claim)?;

    let mut claim = Claim {
        allowance: ctx.accounts.allowance.key(),
        number,
        route: ctx.accounts.route.key(),
        requester: ctx.accounts.requester.key(),
        amount,
        biller_hash,
        period_index,
        rules_version: ctx.accounts.allowance.rules_version,
        state: ClaimState::Requested,
        requested_at: now,
        expires_at: now
            .checked_add(CLAIM_LIFETIME_SECONDS)
            .ok_or(VaultError::MathOverflow)?,
        released_at: None,
        receipt_hash: None,
        bump: ctx.bumps.claim,
    };
    let allowance = &mut ctx.accounts.allowance;
    allowance.next_claim = number.checked_add(1).ok_or(VaultError::MathOverflow)?;
    allowance.pending_claim = Some(PendingClaim { number, amount });
    emit_cpi!(ClaimRequested {
        allowance: claim.allowance,
        claim: ctx.accounts.claim.key(),
        number,
        route: claim.route,
        requester: claim.requester,
        amount,
        biller_hash,
        period_index,
        rules_version: claim.rules_version,
        expires_at: claim.expires_at,
        time: now,
    });

    if !needs_guardian && ctx.accounts.route.kind.is_partner() {
        claim.state = ClaimState::Approved;
        emit_cpi!(ClaimApproved {
            allowance: claim.allowance,
            claim: ctx.accounts.claim.key(),
            number,
            route: claim.route,
            amount,
            biller_hash,
            rules_version: claim.rules_version,
            expires_at: claim.expires_at,
            time: now,
        });
    } else if !needs_guardian {
        release(
            Release {
                event_authority: ctx.accounts.event_authority.to_account_info(),
                claim_address: ctx.accounts.claim.key(),
                claim: &mut claim,
                allowance: &mut ctx.accounts.allowance,
                mint: &ctx.accounts.mint,
                vault: &ctx.accounts.vault,
                destination: &ctx.accounts.destination,
                token_program: &ctx.accounts.token_program,
            },
            now,
        )?;
    }
    claim.try_serialize(&mut &mut ctx.accounts.claim.try_borrow_mut_data()?[..])
}

fn require_claimant(allowance: &Allowance, requester: Pubkey) -> Result<()> {
    require!(
        requester == allowance.sender || allowance.spender == Some(requester),
        VaultError::NotClaimant
    );
    Ok(())
}

/// Creates the claim account with lamports from the reserve. Anchor's `init` is not used, so the
/// number is checked first and a short reserve has a named error. The address may already hold
/// lamports a stranger sent, so then it is topped up, allocated and assigned instead.
fn create_claim_account(accounts: &RequestClaim, number: u64, claim_bump: u8) -> Result<()> {
    let space = Claim::DISCRIMINATOR.len() + Claim::INIT_SPACE;
    let rent = Rent::get()?.minimum_balance(space);
    let held = accounts.claim.lamports();
    let due = rent.saturating_sub(held);
    let remaining = accounts
        .rent_reserve
        .lamports()
        .checked_sub(due)
        .ok_or(VaultError::InsufficientReserve)?;
    reserve::require_allowed_balance(remaining)?;

    let allowance = accounts.allowance.key();
    let reserve_bump = [accounts.allowance.bumps.rent_reserve];
    let reserve_seeds: [&[u8]; 3] = [RENT_SEED, allowance.as_ref(), &reserve_bump];
    let number = number.to_le_bytes();
    let claim_bump = [claim_bump];
    let claim_seeds: [&[u8]; 4] = [CLAIM_SEED, allowance.as_ref(), &number, &claim_bump];
    let signers: [&[&[u8]]; 2] = [&reserve_seeds, &claim_seeds];
    let program = accounts.system_program.key();
    let from = accounts.rent_reserve.to_account_info();
    let claim = accounts.claim.to_account_info();
    let space = u64::try_from(space).map_err(|_| VaultError::MathOverflow)?;

    if held == 0 {
        let create = CreateAccount { from, to: claim };
        return system_program::create_account(
            CpiContext::new_with_signer(program, create, &signers),
            rent,
            space,
            &crate::ID,
        );
    }
    if due > 0 {
        let transfer = Transfer {
            from,
            to: claim.clone(),
        };
        system_program::transfer(
            CpiContext::new_with_signer(program, transfer, &signers),
            due,
        )?;
    }
    let allocate = Allocate {
        account_to_allocate: claim.clone(),
    };
    system_program::allocate(
        CpiContext::new_with_signer(program, allocate, &signers),
        space,
    )?;
    let assign = Assign {
        account_to_assign: claim,
    };
    system_program::assign(
        CpiContext::new_with_signer(program, assign, &signers),
        &crate::ID,
    )
}
