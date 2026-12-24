//! The level-2 pause. It stops request, approve and capture, and expires on its own.

use anchor_lang::prelude::*;

use crate::{
    constants::*,
    error::VaultError,
    events::{ProgramPauseLifted, ProgramPauseSet},
    rules::after,
    state::*,
};

/// Accounts for setting and lifting the pause.
#[event_cpi]
#[derive(Accounts)]
pub struct ProgramPause<'info> {
    /// The key recorded in `Config`.
    pub pause_authority: Signer<'info>,
    /// The one config.
    #[account(
        mut,
        seeds = [CONFIG_SEED],
        bump = config.bump,
        has_one = pause_authority @ VaultError::NotPauseAuthority,
    )]
    pub config: Box<Account<'info, Config>>,
}

/// Pauses for `seconds`. Refused while a pause runs and for a while after it, so one key cannot
/// hold claims stopped forever.
pub fn handle_set_program_pause(ctx: Context<ProgramPause>, seconds: i64) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    require!(
        seconds > 0 && seconds <= MAX_PROGRAM_PAUSE_SECONDS,
        VaultError::PauseLengthOutOfBounds
    );
    let config = &mut ctx.accounts.config;
    require!(now >= config.cooldown_end, VaultError::PauseTooSoon);
    config.paused_until = after(now, seconds)?;
    config.cooldown_end = after(config.paused_until, PROGRAM_PAUSE_GAP_SECONDS)?;

    emit_cpi!(ProgramPauseSet {
        config: config.key(),
        paused_until: config.paused_until,
        cooldown_end: config.cooldown_end,
        time: now,
    });
    Ok(())
}

/// Ends a running pause now. The gap before the next one counts from here.
pub fn handle_lift_program_pause(ctx: Context<ProgramPause>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let config = &mut ctx.accounts.config;
    require!(now < config.paused_until, VaultError::ProgramNotPaused);
    config.paused_until = now;
    config.cooldown_end = after(now, PROGRAM_PAUSE_GAP_SECONDS)?;

    emit_cpi!(ProgramPauseLifted {
        config: config.key(),
        paused_until: config.paused_until,
        cooldown_end: config.cooldown_end,
        time: now,
    });
    Ok(())
}
