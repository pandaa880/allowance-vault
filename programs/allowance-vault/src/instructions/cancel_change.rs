//! Dropping a queued change before it applies.

use anchor_lang::prelude::*;

use crate::{
    constants::*, error::VaultError, events::ChangeCancelled, guardian::current_guardian, state::*,
};

/// Accounts for cancelling a queued change.
#[event_cpi]
#[derive(Accounts)]
pub struct CancelChange<'info> {
    /// The sender, or the guardian for anything but a guardian change.
    pub canceller: Signer<'info>,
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

/// The guardian cannot cancel a guardian change, or they could never be removed.
pub fn handle_cancel_change(ctx: Context<CancelChange>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let canceller = ctx.accounts.canceller.key();
    let kind = ctx.accounts.pending_change.change.kind();
    let allowance = &mut ctx.accounts.allowance;
    if canceller != allowance.sender {
        require!(
            current_guardian(allowance, now) == Some(canceller),
            VaultError::NotCanceller
        );
        require!(kind != ChangeKind::Guardian, VaultError::NotSender);
    }
    allowance.queued = None;

    emit_cpi!(ChangeCancelled {
        allowance: allowance.key(),
        kind,
        canceller,
        time: now,
    });
    Ok(())
}
