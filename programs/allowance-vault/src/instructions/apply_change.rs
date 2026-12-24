//! Applying a queued change of limits, guardian or withdrawal wallet, once it is due.

use anchor_lang::prelude::*;

use crate::{
    constants::*,
    error::VaultError,
    events::{GuardianApplied, LimitsApplied, WithdrawalWalletApplied},
    rules::*,
    state::*,
};

/// Accounts for applying a change that is not a route. No role has to sign.
#[event_cpi]
#[derive(Accounts)]
pub struct ApplyChange<'info> {
    /// The allowance.
    #[account(
        mut,
        seeds = [ALLOWANCE_SEED, allowance.sender.as_ref(), &allowance.id.to_le_bytes()],
        bump = allowance.bumps.allowance,
    )]
    pub allowance: Box<Account<'info, Allowance>>,
    /// Gets the change's rent back.
    /// CHECK: only receives lamports, and the address is fixed. Its owner is not checked: the
    /// sender's key can reassign the wallet, which must not block anyone here.
    #[account(mut, address = allowance.sender @ VaultError::NotSender)]
    pub sender: UncheckedAccount<'info>,
    /// The queued change, closed here.
    #[account(
        mut,
        seeds = [CHANGE_SEED, allowance.key().as_ref()],
        bump = pending_change.bump,
        close = sender,
    )]
    pub pending_change: Box<Account<'info, PendingChange>>,
}

/// Applies queued limits, checked again against the allowance as it is now.
pub fn handle_apply_limits(ctx: Context<ApplyChange>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let Change::Limits(change) = ctx.accounts.pending_change.change else {
        return err!(VaultError::WrongChangeKind);
    };
    require_due(&ctx.accounts.pending_change, now)?;
    let allowance = &mut ctx.accounts.allowance;
    check_limits_change(allowance, &change)?;
    allowance.cap = change.cap.unwrap_or(allowance.cap);
    allowance.threshold = change.threshold.unwrap_or(allowance.threshold);
    allowance.paused &= !change.resume;
    allowance.spender = change.spender.or(allowance.spender);
    finish_apply(allowance)?;

    emit_cpi!(LimitsApplied {
        allowance: allowance.key(),
        cap: allowance.cap,
        threshold: allowance.threshold,
        paused: allowance.paused,
        spender: allowance.spender,
        rules_version: allowance.rules_version,
        time: now,
    });
    Ok(())
}

/// Applies a queued guardian change. A new or removed guardian ends any resignation.
pub fn handle_apply_guardian(ctx: Context<ApplyChange>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let pending = &ctx.accounts.pending_change;
    let Change::Guardian(guardian) = pending.change else {
        return err!(VaultError::WrongChangeKind);
    };
    require_due(pending, now)?;
    // Queued as an addition, so with the short wait, it must not replace anyone.
    let waited = pending
        .applies_at
        .checked_sub(pending.queued_at)
        .ok_or(VaultError::MathOverflow)?;
    require!(
        waited >= guardian_delay(&ctx.accounts.allowance),
        VaultError::ChangeNotDue
    );
    let allowance = &mut ctx.accounts.allowance;
    check_guardian_change(allowance, guardian)?;
    allowance.guardian = guardian;
    allowance.guardian_leave_at = None;
    finish_apply(allowance)?;

    emit_cpi!(GuardianApplied {
        allowance: allowance.key(),
        guardian,
        rules_version: allowance.rules_version,
        time: now,
    });
    Ok(())
}

/// Applies a queued withdrawal wallet.
pub fn handle_apply_withdrawal_wallet(ctx: Context<ApplyChange>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let Change::WithdrawalWallet(wallet) = ctx.accounts.pending_change.change else {
        return err!(VaultError::WrongChangeKind);
    };
    require_due(&ctx.accounts.pending_change, now)?;
    let allowance = &mut ctx.accounts.allowance;
    require!(
        wallet != allowance.withdrawal_wallet,
        VaultError::NothingToChange
    );
    check_withdrawal_wallet(wallet, allowance.key())?;
    allowance.withdrawal_wallet = wallet;
    finish_apply(allowance)?;

    emit_cpi!(WithdrawalWalletApplied {
        allowance: allowance.key(),
        withdrawal_wallet: wallet,
        rules_version: allowance.rules_version,
        time: now,
    });
    Ok(())
}
