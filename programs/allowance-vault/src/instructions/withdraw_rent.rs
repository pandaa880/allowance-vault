//! Taking SOL back out of the rent reserve.

use anchor_lang::{
    prelude::*,
    system_program::{self, Transfer},
};

use crate::{constants::*, error::VaultError, events::RentWithdrawn, reserve, state::*};

/// Accounts for taking SOL back out of the rent reserve.
#[event_cpi]
#[derive(Accounts)]
pub struct WithdrawRent<'info> {
    /// Receives the lamports.
    #[account(mut)]
    pub sender: Signer<'info>,
    /// The allowance the reserve belongs to.
    #[account(
        seeds = [ALLOWANCE_SEED, allowance.sender.as_ref(), &allowance.id.to_le_bytes()],
        bump = allowance.bumps.allowance,
        has_one = sender @ VaultError::NotSender,
    )]
    pub allowance: Box<Account<'info, Allowance>>,
    /// The allowance's rent reserve.
    #[account(
        mut,
        seeds = [RENT_SEED, allowance.key().as_ref()],
        bump = allowance.bumps.rent_reserve,
    )]
    pub rent_reserve: SystemAccount<'info>,
    /// The System program.
    pub system_program: Program<'info, System>,
}

/// Returns `amount` lamports to the sender, or everything for `None`. A stranger can add a lamport
/// just before, which would make an exact full amount leave dust and fail.
pub fn handle_withdraw_rent(ctx: Context<WithdrawRent>, amount: Option<u64>) -> Result<()> {
    let balance = ctx.accounts.rent_reserve.lamports();
    let amount = amount.unwrap_or(balance);
    require!(amount > 0, VaultError::ZeroAmount);
    let remaining = balance
        .checked_sub(amount)
        .ok_or(VaultError::InsufficientReserve)?;
    reserve::require_allowed_balance(remaining)?;
    transfer_to_sender(&ctx, amount)?;

    emit_cpi!(RentWithdrawn {
        allowance: ctx.accounts.allowance.key(),
        amount,
        remaining,
        time: Clock::get()?.unix_timestamp,
    });
    Ok(())
}

fn transfer_to_sender(ctx: &Context<WithdrawRent>, amount: u64) -> Result<()> {
    let allowance = ctx.accounts.allowance.key();
    let bump = [ctx.accounts.allowance.bumps.rent_reserve];
    let seeds: [&[u8]; 3] = [RENT_SEED, allowance.as_ref(), &bump];
    let transfer = Transfer {
        from: ctx.accounts.rent_reserve.to_account_info(),
        to: ctx.accounts.sender.to_account_info(),
    };
    system_program::transfer(
        CpiContext::new_with_signer(ctx.accounts.system_program.key(), transfer, &[&seeds]),
        amount,
    )
}
