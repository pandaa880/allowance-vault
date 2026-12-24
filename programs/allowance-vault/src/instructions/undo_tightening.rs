//! The guardian restoring the limits from before a tightening.

use anchor_lang::prelude::*;

use crate::{
    constants::*, error::VaultError, events::TighteningUndone, guardian::require_guardian,
    rules::*, state::*,
};

/// Accounts for undoing a tightening.
#[event_cpi]
#[derive(Accounts)]
pub struct UndoTightening<'info> {
    /// The allowance's guardian.
    pub guardian: Signer<'info>,
    /// The allowance.
    #[account(
        mut,
        seeds = [ALLOWANCE_SEED, allowance.sender.as_ref(), &allowance.id.to_le_bytes()],
        bump = allowance.bumps.allowance,
    )]
    pub allowance: Box<Account<'info, Allowance>>,
    /// Gets the rent of a dropped change.
    /// CHECK: only receives lamports, and the address is fixed. Its owner is not checked: the
    /// sender's key can reassign the wallet, which must not block anyone here.
    #[account(mut, address = allowance.sender @ VaultError::NotSender)]
    pub sender: UncheckedAccount<'info>,
    /// The queued change; required if it is one that an undo drops.
    #[account(
        mut,
        seeds = [CHANGE_SEED, allowance.key().as_ref()],
        bump = pending_change.bump,
    )]
    pub pending_change: Option<Box<Account<'info, PendingChange>>>,
}

/// Restores the cap, threshold and pause, once. A spender or route stays switched off, since it
/// may have been switched off for being compromised.
pub fn handle_undo_tightening(ctx: Context<UndoTightening>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let passed = ctx.accounts.pending_change.is_some();
    let allowance = &mut ctx.accounts.allowance;
    require_guardian(allowance, ctx.accounts.guardian.key(), now)?;
    let snapshot = allowance.undo.ok_or(VaultError::NothingToUndo)?;
    require!(is_live(&snapshot, now)?, VaultError::NothingToUndo);
    allowance.cap = snapshot.cap;
    allowance.threshold = snapshot.threshold;
    allowance.paused = snapshot.paused;
    allowance.undo = None;
    raise_version(allowance)?;
    let dropped = drop_queued(allowance, passed)?;

    emit_cpi!(TighteningUndone {
        allowance: allowance.key(),
        cap: allowance.cap,
        threshold: allowance.threshold,
        paused: allowance.paused,
        dropped,
        rules_version: allowance.rules_version,
        time: now,
    });
    if let (Some(_), Some(change)) = (dropped, &ctx.accounts.pending_change) {
        change.close(ctx.accounts.sender.to_account_info())?;
    }
    Ok(())
}
