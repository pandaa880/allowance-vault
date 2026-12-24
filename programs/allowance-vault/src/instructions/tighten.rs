//! Making the rules stricter, at once.

use anchor_lang::prelude::*;

use crate::{constants::*, error::VaultError, events::RulesTightened, rules::*, state::*};

/// What to make stricter. An absent or false value stays as it is.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, Default)]
pub struct TightenArgs {
    /// New cap per period, not above the current one.
    pub cap: Option<u64>,
    /// New threshold, not above the current one.
    pub threshold: Option<u64>,
    /// Sets the level-1 pause.
    pub pause: bool,
    /// Removes the spender.
    pub revoke_spender: bool,
}

/// Accounts for tightening.
#[event_cpi]
#[derive(Accounts)]
pub struct Tighten<'info> {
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
    /// The queued change; required if it is one that a tightening drops.
    #[account(
        mut,
        seeds = [CHANGE_SEED, allowance.key().as_ref()],
        bump = pending_change.bump,
    )]
    pub pending_change: Option<Box<Account<'info, PendingChange>>>,
}

/// Applies every given value, all of which have to be stricter or equal.
pub fn handle_tighten(ctx: Context<Tighten>, args: TightenArgs) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let passed = ctx.accounts.pending_change.is_some();
    let allowance = &mut ctx.accounts.allowance;
    let limits_changed = require_stricter(allowance, &args)?;
    if limits_changed {
        let before = UndoSnapshot {
            cap: allowance.cap,
            threshold: allowance.threshold,
            paused: allowance.paused,
            taken_at: now,
        };
        take_snapshot(allowance, before)?;
    }
    allowance.cap = args.cap.unwrap_or(allowance.cap);
    allowance.threshold = args.threshold.unwrap_or(allowance.threshold);
    check_limits(allowance.cap, allowance.threshold)?;
    allowance.paused |= args.pause;
    if args.revoke_spender {
        allowance.spender = None;
    }
    raise_version(allowance)?;
    let dropped = drop_queued(allowance, passed)?;

    emit_cpi!(RulesTightened {
        allowance: allowance.key(),
        cap: allowance.cap,
        threshold: allowance.threshold,
        paused: allowance.paused,
        spender: allowance.spender,
        dropped,
        rules_version: allowance.rules_version,
        time: now,
    });
    // After the event: a self-call must not run between moving lamports and returning.
    if let (Some(_), Some(change)) = (dropped, &ctx.accounts.pending_change) {
        change.close(ctx.accounts.sender.to_account_info())?;
    }
    Ok(())
}

/// Refuses anything looser and a call that changes nothing. Returns whether the cap, threshold or
/// pause change, which is what an undo can restore.
fn require_stricter(allowance: &Allowance, args: &TightenArgs) -> Result<bool> {
    let cap = args.cap.unwrap_or(allowance.cap);
    let threshold = args.threshold.unwrap_or(allowance.threshold);
    require!(
        cap <= allowance.cap && threshold <= allowance.threshold,
        VaultError::NotStricter
    );
    let limits =
        cap < allowance.cap || threshold < allowance.threshold || (args.pause && !allowance.paused);
    let revokes = args.revoke_spender && allowance.spender.is_some();
    require!(limits || revokes, VaultError::NotStricter);
    Ok(limits)
}
