//! The guardian leaving. It is kept on the allowance, so the sender cannot block or cancel it.

use anchor_lang::prelude::*;

use crate::{
    constants::*,
    error::VaultError,
    events::{GuardianLeft, GuardianResigning, ResignationCancelled},
    guardian::require_guardian,
    rules::*,
    state::*,
};

/// Accounts for resigning and for taking it back.
#[event_cpi]
#[derive(Accounts)]
pub struct Resign<'info> {
    /// The allowance's guardian.
    pub guardian: Signer<'info>,
    /// The allowance.
    #[account(
        mut,
        seeds = [ALLOWANCE_SEED, allowance.sender.as_ref(), &allowance.id.to_le_bytes()],
        bump = allowance.bumps.allowance,
    )]
    pub allowance: Box<Account<'info, Allowance>>,
}

/// Accounts for ending a resignation that is due. No role has to sign.
#[event_cpi]
#[derive(Accounts)]
pub struct FinishResignation<'info> {
    /// The allowance.
    #[account(
        mut,
        seeds = [ALLOWANCE_SEED, allowance.sender.as_ref(), &allowance.id.to_le_bytes()],
        bump = allowance.bumps.allowance,
    )]
    pub allowance: Box<Account<'info, Allowance>>,
}

/// Starts the notice. Asking twice is refused, so the date cannot move.
pub fn handle_resign(ctx: Context<Resign>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let guardian = ctx.accounts.guardian.key();
    let allowance = &mut ctx.accounts.allowance;
    require_guardian(allowance, guardian, now)?;
    require!(
        allowance.guardian_leave_at.is_none(),
        VaultError::AlreadyResigning
    );
    let leave_at = after(now, LONG_DELAY_SECONDS)?;
    // The rules version stays: nobody has left yet, and otherwise a guardian could kill every
    // waiting claim, small ones too, by resigning and taking it back.
    allowance.guardian_leave_at = Some(leave_at);

    emit_cpi!(GuardianResigning {
        allowance: allowance.key(),
        guardian,
        leave_at,
        rules_version: allowance.rules_version,
        time: now,
    });
    Ok(())
}

/// Takes the resignation back, which only works before the leave date.
pub fn handle_cancel_resignation(ctx: Context<Resign>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let guardian = ctx.accounts.guardian.key();
    let allowance = &mut ctx.accounts.allowance;
    require_guardian(allowance, guardian, now)?;
    require!(
        allowance.guardian_leave_at.is_some(),
        VaultError::NotResigning
    );
    allowance.guardian_leave_at = None;

    emit_cpi!(ResignationCancelled {
        allowance: allowance.key(),
        guardian,
        rules_version: allowance.rules_version,
        time: now,
    });
    Ok(())
}

/// Removes a guardian whose date has passed. They already stopped counting on that date.
pub fn handle_finish_resignation(ctx: Context<FinishResignation>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let allowance = &mut ctx.accounts.allowance;
    let leave_at = allowance
        .guardian_leave_at
        .ok_or(VaultError::NotResigning)?;
    require!(now >= leave_at, VaultError::ResignationNotDue);
    let guardian = allowance.guardian.take().ok_or(VaultError::NotResigning)?;
    allowance.guardian_leave_at = None;
    allowance.undo = None;
    raise_version(allowance)?;

    emit_cpi!(GuardianLeft {
        allowance: allowance.key(),
        guardian,
        rules_version: allowance.rules_version,
        time: now,
    });
    Ok(())
}
