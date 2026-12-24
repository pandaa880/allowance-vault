//! Adding a queued route, once it is due.

use anchor_lang::{
    prelude::*,
    system_program::{self, Allocate, Assign},
};
use anchor_spl::token::TokenAccount;

use crate::{constants::*, error::VaultError, events::RouteApplied, rules::*, state::*};

/// Accounts for applying a queued route. No role has to sign, and the caller pays only the fee.
#[event_cpi]
#[derive(Accounts)]
pub struct ApplyRoute<'info> {
    /// The allowance.
    #[account(
        mut,
        seeds = [ALLOWANCE_SEED, allowance.sender.as_ref(), &allowance.id.to_le_bytes()],
        bump = allowance.bumps.allowance,
    )]
    pub allowance: Box<Account<'info, Allowance>>,
    /// Gets the change's rent and whatever the route did not need.
    /// CHECK: only receives lamports, and the address is fixed. Its owner is not checked: the
    /// sender's key can reassign the wallet, which must not block anyone here.
    #[account(mut, address = allowance.sender @ VaultError::NotSender)]
    pub sender: UncheckedAccount<'info>,
    /// The queued change, which holds the route's rent.
    #[account(
        mut,
        seeds = [CHANGE_SEED, allowance.key().as_ref()],
        bump = pending_change.bump,
        close = sender,
    )]
    pub pending_change: Box<Account<'info, PendingChange>>,
    /// The queued destination, checked again.
    pub destination: Box<Account<'info, TokenAccount>>,
    /// CHECK: the address is fixed by the seeds; the handler creates it.
    #[account(
        mut,
        seeds = [ROUTE_SEED, allowance.key().as_ref(), &[allowance.next_route]],
        bump
    )]
    pub route: UncheckedAccount<'info>,
    /// The System program.
    pub system_program: Program<'info, System>,
}

/// Checks the route again and creates it with the lamports the sender left in the change.
pub fn handle_apply_route(ctx: Context<ApplyRoute>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let Change::Route {
        kind,
        destination,
        attester,
    } = ctx.accounts.pending_change.change
    else {
        return err!(VaultError::WrongChangeKind);
    };
    require_due(&ctx.accounts.pending_change, now)?;
    require_keys_eq!(
        ctx.accounts.destination.key(),
        destination,
        VaultError::WrongDestination
    );
    check_new_route(
        &ctx.accounts.allowance,
        destination,
        ctx.accounts.destination.mint,
        ctx.accounts.destination.owner,
        kind,
        attester,
    )?;

    let number = ctx.accounts.allowance.next_route;
    let space = Route::DISCRIMINATOR.len() + Route::INIT_SPACE;
    allocate_route(ctx.accounts, number, ctx.bumps.route, space)?;
    let route = Route {
        allowance: ctx.accounts.allowance.key(),
        number,
        kind,
        destination,
        attester,
        active: true,
        bump: ctx.bumps.route,
    };
    route.try_serialize(&mut &mut ctx.accounts.route.try_borrow_mut_data()?[..])?;
    let allowance = &mut ctx.accounts.allowance;
    allowance.next_route = number.checked_add(1).ok_or(VaultError::MathOverflow)?;
    finish_apply(allowance)?;

    emit_cpi!(RouteApplied {
        allowance: allowance.key(),
        route: ctx.accounts.route.key(),
        number,
        kind,
        destination,
        attester,
        rules_version: allowance.rules_version,
        time: now,
    });
    // Last: a self-call must not run between moving lamports and returning.
    pay_route_rent(ctx.accounts, space)
}

/// Gives the address its space and owner. It may already hold a stranger's lamports, which
/// `create_account` would refuse.
fn allocate_route(accounts: &ApplyRoute, number: u8, bump: u8, space: usize) -> Result<()> {
    let allowance = accounts.allowance.key();
    let (number, bump) = ([number], [bump]);
    let seeds: [&[u8]; 4] = [ROUTE_SEED, allowance.as_ref(), &number, &bump];
    let program = accounts.system_program.key();
    let allocate = Allocate {
        account_to_allocate: accounts.route.to_account_info(),
    };
    system_program::allocate(
        CpiContext::new_with_signer(program, allocate, &[&seeds]),
        u64::try_from(space).map_err(|_| VaultError::MathOverflow)?,
    )?;
    let assign = Assign {
        account_to_assign: accounts.route.to_account_info(),
    };
    system_program::assign(
        CpiContext::new_with_signer(program, assign, &[&seeds]),
        &crate::ID,
    )
}

/// Both accounts are ours, so lamports move without the System program.
fn pay_route_rent(accounts: &ApplyRoute, space: usize) -> Result<()> {
    let route = accounts.route.to_account_info();
    let change = accounts.pending_change.to_account_info();
    let due = Rent::get()?
        .minimum_balance(space)
        .saturating_sub(route.lamports());
    let left = change
        .lamports()
        .checked_sub(due)
        .ok_or(VaultError::InsufficientReserve)?;
    let paid = route
        .lamports()
        .checked_add(due)
        .ok_or(VaultError::MathOverflow)?;
    **change.try_borrow_mut_lamports()? = left;
    **route.try_borrow_mut_lamports()? = paid;
    Ok(())
}
