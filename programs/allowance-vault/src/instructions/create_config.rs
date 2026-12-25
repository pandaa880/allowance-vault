//! Setting up the level-2 pause, once.

use anchor_lang::{prelude::*, solana_program::bpf_loader_upgradeable};

use crate::{constants::*, error::VaultError, events::ConfigCreated, state::*};

/// Accounts for creating the `Config`.
#[event_cpi]
#[derive(Accounts)]
pub struct CreateConfig<'info> {
    /// The program's upgrade authority, who also pays the rent.
    #[account(mut)]
    pub authority: Signer<'info>,
    /// The one config.
    #[account(
        init,
        payer = authority,
        space = Config::DISCRIMINATOR.len() + Config::INIT_SPACE,
        seeds = [CONFIG_SEED],
        bump
    )]
    pub config: Account<'info, Config>,
    /// The loader's record of this program, which names the upgrade authority. Its address is
    /// derived from our own id, so no other program's record can stand in.
    #[account(
        seeds = [crate::ID.as_ref()],
        bump,
        seeds::program = bpf_loader_upgradeable::ID,
        constraint = program_data.upgrade_authority_address == Some(authority.key())
            @ VaultError::NotUpgradeAuthority,
    )]
    pub program_data: Box<Account<'info, ProgramData>>,
    /// The System program.
    pub system_program: Program<'info, System>,
}

/// Records who may pause. Only the upgrade authority, so a stranger cannot get there first.
pub fn handle_create_config(ctx: Context<CreateConfig>, pause_authority: Pubkey) -> Result<()> {
    require!(
        pause_authority != Pubkey::default(),
        VaultError::DefaultAddress
    );
    ctx.accounts.config.set_inner(Config {
        pause_authority,
        paused_until: 0,
        cooldown_end: 0,
        bump: ctx.bumps.config,
    });

    emit_cpi!(ConfigCreated {
        config: ctx.accounts.config.key(),
        pause_authority,
        time: Clock::get()?.unix_timestamp,
    });
    Ok(())
}
