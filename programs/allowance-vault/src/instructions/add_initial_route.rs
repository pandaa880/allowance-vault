//! Adding a route before the allowance is ever used.

use anchor_lang::prelude::*;
use anchor_spl::token::TokenAccount;

use crate::{constants::*, error::VaultError, events::RouteAdded, state::*};

/// What a new route is.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct AddRouteArgs {
    /// How money leaves on it.
    pub kind: RouteKind,
    /// The partner's key: required on partner routes, forbidden on wallet routes.
    pub attester: Option<Pubkey>,
}

/// Accounts for adding one of the first routes.
#[event_cpi]
#[derive(Accounts)]
pub struct AddInitialRoute<'info> {
    /// Pays for the route.
    #[account(mut)]
    pub sender: Signer<'info>,
    /// The allowance getting the route.
    #[account(
        mut,
        seeds = [ALLOWANCE_SEED, allowance.sender.as_ref(), &allowance.id.to_le_bytes()],
        bump = allowance.bumps.allowance,
        has_one = sender @ VaultError::NotSender,
    )]
    pub allowance: Box<Account<'info, Allowance>>,
    /// The allowance's vault, which no route may pay into.
    #[account(seeds = [VAULT_SEED, allowance.key().as_ref()], bump = allowance.bumps.vault)]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// The allowance's rent reserve, whose address no destination may belong to.
    #[account(seeds = [RENT_SEED, allowance.key().as_ref()], bump = allowance.bumps.rent_reserve)]
    pub rent_reserve: SystemAccount<'info>,
    /// Classic token account the route will pay into.
    #[account(
        constraint = destination.mint == allowance.mint @ VaultError::WrongMint,
        constraint = destination.key() != vault.key() @ VaultError::DestinationIsVault,
        // Money in any other account owned by one of our addresses could never be moved again.
        constraint = ![allowance.key(), vault.key(), rent_reserve.key()].contains(&destination.owner)
            @ VaultError::DestinationOwnedByAllowance,
    )]
    pub destination: Box<Account<'info, TokenAccount>>,
    /// The new route.
    #[account(
        init,
        payer = sender,
        space = Route::DISCRIMINATOR.len() + Route::INIT_SPACE,
        seeds = [ROUTE_SEED, allowance.key().as_ref(), &[allowance.next_route]],
        bump
    )]
    pub route: Account<'info, Route>,
    /// The System program.
    pub system_program: Program<'info, System>,
}

/// Adds a route without delay, which is safe only while there is nothing to take.
pub fn handle_add_initial_route(ctx: Context<AddInitialRoute>, args: AddRouteArgs) -> Result<()> {
    let allowance = &ctx.accounts.allowance;
    require!(
        !allowance.ever_funded && allowance.next_claim == 0,
        VaultError::AllowanceAlreadyUsed
    );
    require!(allowance.next_route < MAX_ROUTES, VaultError::TooManyRoutes);
    check_attester(&args)?;

    let number = allowance.next_route;
    let route = Route {
        allowance: allowance.key(),
        number,
        kind: args.kind,
        destination: ctx.accounts.destination.key(),
        attester: args.attester,
        active: true,
        bump: ctx.bumps.route,
    };
    ctx.accounts.route.set_inner(route);
    ctx.accounts.allowance.next_route = number.checked_add(1).ok_or(VaultError::MathOverflow)?;

    emit_cpi!(RouteAdded {
        allowance: ctx.accounts.allowance.key(),
        route: ctx.accounts.route.key(),
        number,
        kind: args.kind,
        destination: ctx.accounts.destination.key(),
        attester: args.attester,
        time: Clock::get()?.unix_timestamp,
    });
    Ok(())
}

fn check_attester(args: &AddRouteArgs) -> Result<()> {
    require!(
        args.attester != Some(Pubkey::default()),
        VaultError::DefaultAddress
    );
    if args.kind.is_partner() {
        require!(args.attester.is_some(), VaultError::AttesterRequired);
    } else {
        require!(args.attester.is_none(), VaultError::AttesterNotAllowed);
    }
    Ok(())
}
