//! Queuing a new route.

use anchor_lang::{
    prelude::*,
    system_program::{self, Transfer},
};
use anchor_spl::token::TokenAccount;

use super::queue_change::record;
use crate::{
    constants::*, error::VaultError, events::RouteQueued, rules::*, state::*, AddRouteArgs,
};

/// Accounts for queuing a route.
#[event_cpi]
#[derive(Accounts)]
pub struct QueueRoute<'info> {
    /// Pays the change's and the route's rent now.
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
    /// Classic token account the route will pay into.
    pub destination: Box<Account<'info, TokenAccount>>,
    /// The one queued change.
    #[account(
        init,
        payer = sender,
        space = PendingChange::DISCRIMINATOR.len() + PendingChange::INIT_SPACE,
        seeds = [CHANGE_SEED, allowance.key().as_ref()],
        bump
    )]
    pub pending_change: Box<Account<'info, PendingChange>>,
    /// The System program.
    pub system_program: Program<'info, System>,
}

/// Queues the route and collects its rent, so whoever applies it pays only the fee.
pub fn handle_queue_route(ctx: Context<QueueRoute>, args: AddRouteArgs) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let destination = &ctx.accounts.destination;
    check_new_route(
        &ctx.accounts.allowance,
        destination.key(),
        destination.mint,
        destination.owner,
        args.kind,
        args.attester,
    )?;
    let change = Change::Route {
        kind: args.kind,
        destination: destination.key(),
        attester: args.attester,
    };
    let applies_at = record(
        &mut ctx.accounts.allowance,
        &mut ctx.accounts.pending_change,
        ctx.bumps.pending_change,
        change,
        SHORT_DELAY_SECONDS,
        now,
    )?;
    let rent = Rent::get()?.minimum_balance(Route::DISCRIMINATOR.len() + Route::INIT_SPACE);
    let transfer = Transfer {
        from: ctx.accounts.sender.to_account_info(),
        to: ctx.accounts.pending_change.to_account_info(),
    };
    system_program::transfer(
        CpiContext::new(ctx.accounts.system_program.key(), transfer),
        rent,
    )?;

    emit_cpi!(RouteQueued {
        allowance: ctx.accounts.allowance.key(),
        kind: args.kind,
        destination: ctx.accounts.destination.key(),
        attester: args.attester,
        applies_at,
        time: now,
    });
    Ok(())
}
