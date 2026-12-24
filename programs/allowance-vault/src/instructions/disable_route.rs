//! Switching a route off, for good.

use anchor_lang::prelude::*;

use crate::{constants::*, error::VaultError, events::RouteDisabled, rules::*, state::*};

/// Accounts for disabling a route.
#[event_cpi]
#[derive(Accounts)]
pub struct DisableRoute<'info> {
    /// Also gets the rent of a dropped change.
    #[account(mut)]
    pub sender: Signer<'info>,
    /// The allowance.
    #[account(
        mut,
        seeds = [ALLOWANCE_SEED, allowance.sender.as_ref(), &allowance.id.to_le_bytes()],
        bump = allowance.bumps.allowance,
        has_one = sender @ VaultError::NotSender,
    )]
    pub allowance: Box<Account<'info, Allowance>>,
    /// The route to switch off.
    #[account(
        mut,
        seeds = [ROUTE_SEED, allowance.key().as_ref(), &[route.number]],
        bump = route.bump,
    )]
    pub route: Box<Account<'info, Route>>,
    /// CHECK: the address is fixed by the seeds. It is empty when nothing is queued, and always
    /// asked for, so a change that was cancelled or applied a moment ago cannot make this fail.
    #[account(mut, seeds = [CHANGE_SEED, allowance.key().as_ref()], bump)]
    pub pending_change: UncheckedAccount<'info>,
}

/// No instruction sets a route active again; the sender queues a new one instead.
pub fn handle_disable_route(ctx: Context<DisableRoute>) -> Result<()> {
    require!(ctx.accounts.route.active, VaultError::RouteInactive);
    ctx.accounts.route.active = false;
    let allowance = &mut ctx.accounts.allowance;
    raise_version(allowance)?;
    let dropped = drop_queued(allowance);

    emit_cpi!(RouteDisabled {
        allowance: allowance.key(),
        route: ctx.accounts.route.key(),
        number: ctx.accounts.route.number,
        dropped,
        rules_version: allowance.rules_version,
        time: Clock::get()?.unix_timestamp,
    });
    if dropped.is_some() {
        close_change(&ctx.accounts.pending_change, &ctx.accounts.sender)?;
    }
    Ok(())
}
