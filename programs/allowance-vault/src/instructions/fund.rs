//! Moving USDC into the vault.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, TransferChecked};

use crate::{constants::*, error::VaultError, events::Funded, state::*};

/// Accounts for funding a vault. Anyone may fund once the sender has.
#[event_cpi]
#[derive(Accounts)]
pub struct Fund<'info> {
    /// Owner or delegate of `source`; the Token program checks it.
    pub funder: Signer<'info>,
    /// The allowance being funded.
    #[account(
        mut,
        seeds = [ALLOWANCE_SEED, allowance.sender.as_ref(), &allowance.id.to_le_bytes()],
        bump = allowance.bumps.allowance,
    )]
    pub allowance: Box<Account<'info, Allowance>>,
    /// The allowance's mint.
    #[account(address = allowance.mint @ VaultError::WrongMint)]
    pub mint: Box<Account<'info, Mint>>,
    /// Token account the USDC comes from.
    #[account(mut, constraint = source.mint == allowance.mint @ VaultError::WrongMint)]
    pub source: Box<Account<'info, TokenAccount>>,
    /// The allowance's vault.
    #[account(
        mut,
        seeds = [VAULT_SEED, allowance.key().as_ref()],
        bump = allowance.bumps.vault,
    )]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// The classic Token program.
    pub token_program: Program<'info, Token>,
}

/// Moves `amount` into the vault and counts what arrived.
pub fn handle_fund(ctx: Context<Fund>, amount: u64) -> Result<()> {
    require!(amount > 0, VaultError::ZeroAmount);
    // The first funding ends the undelayed adding of routes, so only the sender may trigger it.
    let allowance = &ctx.accounts.allowance;
    require!(
        allowance.ever_funded || ctx.accounts.funder.key() == allowance.sender,
        VaultError::FirstFundingNotSender
    );
    let before = ctx.accounts.vault.amount;
    transfer_to_vault(ctx.accounts, amount)?;
    ctx.accounts.vault.reload()?;
    // Counted from the vault itself, so what is tracked is what arrived.
    let received = ctx
        .accounts
        .vault
        .amount
        .checked_sub(before)
        .ok_or(VaultError::MathOverflow)?;

    let allowance = &mut ctx.accounts.allowance;
    allowance.tracked_funds = allowance
        .tracked_funds
        .checked_add(received)
        .ok_or(VaultError::MathOverflow)?;
    allowance.ever_funded = true;

    emit_cpi!(Funded {
        allowance: ctx.accounts.allowance.key(),
        funder: ctx.accounts.funder.key(),
        amount: received,
        tracked_funds: ctx.accounts.allowance.tracked_funds,
        time: Clock::get()?.unix_timestamp,
    });
    Ok(())
}

fn transfer_to_vault(accounts: &Fund, amount: u64) -> Result<()> {
    let transfer = TransferChecked {
        from: accounts.source.to_account_info(),
        mint: accounts.mint.to_account_info(),
        to: accounts.vault.to_account_info(),
        authority: accounts.funder.to_account_info(),
    };
    token::transfer_checked(
        CpiContext::new(accounts.token_program.key(), transfer),
        amount,
        accounts.mint.decimals,
    )
}
