//! Taking USDC back out.

use anchor_lang::{prelude::*, solana_program::system_program};
use anchor_spl::{
    associated_token::{self, get_associated_token_address_with_program_id, AssociatedToken},
    token::{self, Mint, Token, TokenAccount, TransferChecked},
};

use crate::{constants::*, error::VaultError, events::Withdrawn, state::*};

/// Accounts for taking USDC out. Nothing here depends on the guardian, the spender or a pause.
#[event_cpi]
#[derive(Accounts)]
pub struct Withdraw<'info> {
    /// Also pays for the withdrawal token account if it has to be created.
    #[account(mut)]
    pub sender: Signer<'info>,
    /// The allowance being withdrawn from.
    #[account(
        mut,
        seeds = [ALLOWANCE_SEED, allowance.sender.as_ref(), &allowance.id.to_le_bytes()],
        bump = allowance.bumps.allowance,
        has_one = sender @ VaultError::NotSender,
    )]
    pub allowance: Box<Account<'info, Allowance>>,
    /// The allowance's mint.
    #[account(address = allowance.mint @ VaultError::WrongMint)]
    pub mint: Box<Account<'info, Mint>>,
    /// The allowance's vault.
    #[account(
        mut,
        seeds = [VAULT_SEED, allowance.key().as_ref()],
        bump = allowance.bumps.vault,
    )]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// CHECK: only its address is used, and it must be the recorded wallet.
    #[account(address = allowance.withdrawal_wallet @ VaultError::WrongWithdrawalWallet)]
    pub withdrawal_wallet: UncheckedAccount<'info>,
    /// CHECK: the address is fixed here; the contents are checked after it is sure to exist.
    #[account(
        mut,
        address = get_associated_token_address_with_program_id(
            &allowance.withdrawal_wallet,
            &allowance.mint,
            &token::ID,
        ) @ VaultError::WrongWithdrawalAccount,
    )]
    pub destination: UncheckedAccount<'info>,
    /// The classic Token program.
    pub token_program: Program<'info, Token>,
    /// Creates the withdrawal token account.
    pub associated_token_program: Program<'info, AssociatedToken>,
    /// The System program.
    pub system_program: Program<'info, System>,
}

/// Sends `amount` to the recorded wallet. Direct transfers into the vault leave first.
pub fn handle_withdraw(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
    require!(amount > 0, VaultError::ZeroAmount);
    require!(
        amount <= ctx.accounts.vault.amount,
        VaultError::InsufficientVaultBalance
    );
    create_destination_if_missing(ctx.accounts)?;
    check_destination(ctx.accounts)?;
    transfer_from_vault(ctx.accounts, amount)?;
    ctx.accounts.vault.reload()?;
    let balance = ctx.accounts.vault.amount;
    settle_tracked_funds(&mut ctx.accounts.allowance, balance)?;

    emit_cpi!(Withdrawn {
        allowance: ctx.accounts.allowance.key(),
        destination: ctx.accounts.destination.key(),
        amount,
        tracked_funds: ctx.accounts.allowance.tracked_funds,
        rules_version: ctx.accounts.allowance.rules_version,
        time: Clock::get()?.unix_timestamp,
    });
    Ok(())
}

fn create_destination_if_missing(accounts: &Withdraw) -> Result<()> {
    // An existing token account is left to `check_destination`, which names what is wrong with it.
    if *accounts.destination.owner != system_program::ID {
        return Ok(());
    }
    let create = associated_token::Create {
        payer: accounts.sender.to_account_info(),
        associated_token: accounts.destination.to_account_info(),
        authority: accounts.withdrawal_wallet.to_account_info(),
        mint: accounts.mint.to_account_info(),
        system_program: accounts.system_program.to_account_info(),
        token_program: accounts.token_program.to_account_info(),
    };
    associated_token::create_idempotent(CpiContext::new(
        accounts.associated_token_program.key(),
        create,
    ))
}

/// The classic Token program lets a wallet hand its associated account to someone else, so the
/// address alone does not say who would receive the money.
fn check_destination(accounts: &Withdraw) -> Result<()> {
    require_keys_eq!(
        *accounts.destination.owner,
        token::ID,
        VaultError::WrongWithdrawalAccount
    );
    let data = accounts.destination.try_borrow_data()?;
    let destination = TokenAccount::try_deserialize(&mut &data[..])?;
    require_keys_eq!(
        destination.owner,
        accounts.allowance.withdrawal_wallet,
        VaultError::WithdrawalAccountReassigned
    );
    require_keys_eq!(
        destination.mint,
        accounts.allowance.mint,
        VaultError::WrongMint
    );
    Ok(())
}

fn transfer_from_vault(accounts: &Withdraw, amount: u64) -> Result<()> {
    let id = accounts.allowance.id.to_le_bytes();
    let seeds = accounts.allowance.signer_seeds(&id);
    let transfer = TransferChecked {
        from: accounts.vault.to_account_info(),
        mint: accounts.mint.to_account_info(),
        to: accounts.destination.to_account_info(),
        authority: accounts.allowance.to_account_info(),
    };
    token::transfer_checked(
        CpiContext::new_with_signer(accounts.token_program.key(), transfer, &[&seeds]),
        amount,
        accounts.mint.decimals,
    )
}

/// Tracked funds never exceed what the vault holds. A pending claim that no longer fits is made
/// unusable for good, so later funding cannot revive it.
fn settle_tracked_funds(allowance: &mut Allowance, vault_balance: u64) -> Result<()> {
    allowance.tracked_funds = allowance.tracked_funds.min(vault_balance);
    let unaffordable = allowance
        .pending_claim
        .is_some_and(|claim| claim.amount > allowance.tracked_funds);
    if unaffordable {
        allowance.rules_version = allowance
            .rules_version
            .checked_add(1)
            .ok_or(VaultError::MathOverflow)?;
    }
    Ok(())
}
