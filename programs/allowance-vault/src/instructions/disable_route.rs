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
    /// The queued change; required if it is one that a tightening drops.
    #[account(
        mut,
        seeds = [CHANGE_SEED, allowance.key().as_ref()],
        bump = pending_change.bump,
    )]
    pub pending_change: Option<Box<Account<'info, PendingChange>>>,
}

/// No instruction sets a route active again; the sender queues a new one instead.
pub fn handle_disable_route(ctx: Context<DisableRoute>) -> Result<()> {
    require!(ctx.accounts.route.active, VaultError::RouteInactive);
    ctx.accounts.route.active = false;
    let passed = ctx.accounts.pending_change.is_some();
    let allowance = &mut ctx.accounts.allowance;
    raise_version(allowance)?;
    let dropped = drop_queued(allowance, passed)?;

    emit_cpi!(RouteDisabled {
        allowance: allowance.key(),
        route: ctx.accounts.route.key(),
        number: ctx.accounts.route.number,
        dropped,
        rules_version: allowance.rules_version,
        time: Clock::get()?.unix_timestamp,
    });
    if let (Some(_), Some(change)) = (dropped, &ctx.accounts.pending_change) {
        change.close(ctx.accounts.sender.to_account_info())?;
    }
    Ok(())
}
