//! Queuing a change of limits, guardian or withdrawal wallet.

use anchor_lang::prelude::*;

use crate::{
    constants::*,
    error::VaultError,
    events::{GuardianQueued, LimitsQueued, WithdrawalWalletQueued},
    rules::*,
    state::*,
};

/// Accounts for queuing a change that is not a route.
#[event_cpi]
#[derive(Accounts)]
pub struct QueueChange<'info> {
    /// Pays the change's rent and gets it back when the change closes.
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
    /// The one queued change; there can be no second while it exists.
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

/// Records the change and returns the time from which it applies.
pub(crate) fn record(
    allowance: &mut Account<Allowance>,
    pending: &mut Account<PendingChange>,
    bump: u8,
    change: Change,
    delay: i64,
    now: i64,
) -> Result<i64> {
    require!(allowance.queued.is_none(), VaultError::ChangeAlreadyQueued);
    let applies_at = after(now, delay)?;
    pending.set_inner(PendingChange {
        allowance: allowance.key(),
        change,
        queued_at: now,
        applies_at,
        bump,
    });
    allowance.queued = Some(change.kind());
    Ok(applies_at)
}

/// Queues looser, or mixed, limits.
pub fn handle_queue_limits(ctx: Context<QueueChange>, change: LimitsChange) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    check_limits_change(&ctx.accounts.allowance, &change)?;
    let accounts = &mut *ctx.accounts;
    let applies_at = record(
        &mut accounts.allowance,
        &mut accounts.pending_change,
        ctx.bumps.pending_change,
        Change::Limits(change),
        SHORT_DELAY_SECONDS,
        now,
    )?;

    emit_cpi!(LimitsQueued {
        allowance: ctx.accounts.allowance.key(),
        cap: change.cap,
        threshold: change.threshold,
        resume: change.resume,
        spender: change.spender,
        applies_at,
        time: now,
    });
    Ok(())
}

/// Queues adding, removing or replacing the guardian.
pub fn handle_queue_guardian(ctx: Context<QueueChange>, guardian: Option<Pubkey>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    check_guardian_change(&ctx.accounts.allowance, guardian)?;
    let delay = guardian_delay(&ctx.accounts.allowance);
    let accounts = &mut *ctx.accounts;
    let applies_at = record(
        &mut accounts.allowance,
        &mut accounts.pending_change,
        ctx.bumps.pending_change,
        Change::Guardian(guardian),
        delay,
        now,
    )?;

    emit_cpi!(GuardianQueued {
        allowance: ctx.accounts.allowance.key(),
        guardian,
        applies_at,
        time: now,
    });
    Ok(())
}

/// Queues a new withdrawal wallet.
pub fn handle_queue_withdrawal_wallet(ctx: Context<QueueChange>, wallet: Pubkey) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let allowance = &ctx.accounts.allowance;
    require!(
        wallet != allowance.withdrawal_wallet,
        VaultError::NothingToChange
    );
    check_withdrawal_wallet(wallet, allowance.key())?;
    let accounts = &mut *ctx.accounts;
    let applies_at = record(
        &mut accounts.allowance,
        &mut accounts.pending_change,
        ctx.bumps.pending_change,
        Change::WithdrawalWallet(wallet),
        LONG_DELAY_SECONDS,
        now,
    )?;

    emit_cpi!(WithdrawalWalletQueued {
        allowance: ctx.accounts.allowance.key(),
        withdrawal_wallet: wallet,
        applies_at,
        time: now,
    });
    Ok(())
}
