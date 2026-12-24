//! Creating an allowance, its vault and its rent reserve.

use anchor_lang::{
    prelude::*,
    system_program::{self, Transfer},
};
use anchor_spl::token::{Mint, Token, TokenAccount};

use crate::{
    constants::*, error::VaultError, events::AllowanceCreated, period::period_index, reserve,
    state::*,
};

/// Terms chosen by the sender when creating an allowance.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug)]
pub struct CreateAllowanceArgs {
    /// Distinguishes the sender's allowances.
    pub id: u64,
    /// Who may claim besides the sender.
    pub spender: Option<Pubkey>,
    /// Co-signs claims above the threshold.
    pub guardian: Option<Pubkey>,
    /// Where withdrawals will go.
    pub withdrawal_wallet: Pubkey,
    /// Cap per period, in base units.
    pub cap: u64,
    /// Claims above this need the guardian.
    pub threshold: u64,
    /// Start of period 0, a Unix time not in the future.
    pub period_anchor: i64,
    /// Seconds in one period.
    pub period_length: i64,
    /// Lamports to put into the rent reserve; may be zero.
    pub rent_lamports: u64,
}

/// Accounts for creating an allowance.
#[event_cpi]
#[derive(Accounts)]
#[instruction(args: CreateAllowanceArgs)]
pub struct CreateAllowance<'info> {
    /// Pays for the accounts and becomes the sender.
    #[account(mut)]
    pub sender: Signer<'info>,
    /// The vault's mint; the account type requires the classic Token program.
    #[account(constraint = mint.decimals == MINT_DECIMALS @ VaultError::MintDecimals)]
    pub mint: Box<Account<'info, Mint>>,
    /// The new allowance.
    #[account(
        init,
        payer = sender,
        space = Allowance::DISCRIMINATOR.len() + Allowance::INIT_SPACE,
        seeds = [ALLOWANCE_SEED, sender.key().as_ref(), &args.id.to_le_bytes()],
        bump
    )]
    pub allowance: Box<Account<'info, Allowance>>,
    /// Holds the USDC; only the allowance's address can move it.
    #[account(
        init,
        payer = sender,
        seeds = [VAULT_SEED, allowance.key().as_ref()],
        bump,
        token::mint = mint,
        token::authority = allowance,
        token::token_program = token_program,
    )]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// Holds the lamports that will pay for claim accounts.
    #[account(mut, seeds = [RENT_SEED, allowance.key().as_ref()], bump)]
    pub rent_reserve: SystemAccount<'info>,
    /// The classic Token program.
    pub token_program: Program<'info, Token>,
    /// The System program.
    pub system_program: Program<'info, System>,
}

/// Records the terms and funds the rent reserve.
pub fn handle_create_allowance(
    ctx: Context<CreateAllowance>,
    args: CreateAllowanceArgs,
) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let accounts = &ctx.accounts;
    check_roles(&args, accounts.sender.key())?;
    check_withdrawal_wallet(
        args.withdrawal_wallet,
        [
            accounts.allowance.key(),
            accounts.vault.key(),
            accounts.rent_reserve.key(),
        ],
    )?;
    check_limits(&args)?;
    require!(args.period_anchor <= now, VaultError::AnchorInFuture);
    let index = period_index(now, args.period_anchor, args.period_length)?;
    fund_reserve(accounts, args.rent_lamports)?;

    let bumps = AllowanceBumps {
        allowance: ctx.bumps.allowance,
        vault: ctx.bumps.vault,
        rent_reserve: ctx.bumps.rent_reserve,
    };
    let (sender, mint) = (accounts.sender.key(), accounts.mint.key());
    ctx.accounts
        .allowance
        .set_inner(new_allowance(&args, sender, mint, index, bumps));

    emit_cpi!(AllowanceCreated {
        allowance: ctx.accounts.allowance.key(),
        sender,
        id: args.id,
        mint,
        spender: args.spender,
        guardian: args.guardian,
        withdrawal_wallet: args.withdrawal_wallet,
        cap: args.cap,
        threshold: args.threshold,
        period_anchor: args.period_anchor,
        period_length: args.period_length,
        rent_lamports: args.rent_lamports,
        time: now,
    });
    Ok(())
}

fn check_roles(args: &CreateAllowanceArgs, sender: Pubkey) -> Result<()> {
    let nobody = Pubkey::default();
    require!(
        args.spender != Some(nobody)
            && args.guardian != Some(nobody)
            && args.withdrawal_wallet != nobody,
        VaultError::DefaultAddress
    );
    // A guardian who is also the one asking, or the one setting the rules, guards nothing.
    if let Some(guardian) = args.guardian {
        require!(
            guardian != sender && args.spender != Some(guardian),
            VaultError::GuardianNotIndependent
        );
    }
    Ok(())
}

/// USDC sent to a token account of one of the allowance's own addresses could never leave it.
fn check_withdrawal_wallet(wallet: Pubkey, own_accounts: [Pubkey; 3]) -> Result<()> {
    require!(
        !own_accounts.contains(&wallet),
        VaultError::WithdrawalWalletIsOwnAccount
    );
    Ok(())
}

fn check_limits(args: &CreateAllowanceArgs) -> Result<()> {
    require!(
        args.cap > 0 && args.cap <= MAX_CAP,
        VaultError::CapOutOfBounds
    );
    require!(args.threshold <= args.cap, VaultError::ThresholdAboveCap);
    require!(
        (MIN_PERIOD_SECONDS..=MAX_PERIOD_SECONDS).contains(&args.period_length),
        VaultError::PeriodLengthOutOfBounds
    );
    Ok(())
}

fn fund_reserve(accounts: &CreateAllowance, lamports: u64) -> Result<()> {
    // An empty start is left alone, so a stranger's dust on the address cannot block creation.
    if lamports == 0 {
        return Ok(());
    }
    let after = accounts
        .rent_reserve
        .lamports()
        .checked_add(lamports)
        .ok_or(VaultError::MathOverflow)?;
    reserve::require_allowed_balance(after)?;
    let transfer = Transfer {
        from: accounts.sender.to_account_info(),
        to: accounts.rent_reserve.to_account_info(),
    };
    system_program::transfer(
        CpiContext::new(accounts.system_program.key(), transfer),
        lamports,
    )
}

fn new_allowance(
    args: &CreateAllowanceArgs,
    sender: Pubkey,
    mint: Pubkey,
    period_index: u64,
    bumps: AllowanceBumps,
) -> Allowance {
    Allowance {
        sender,
        id: args.id,
        spender: args.spender,
        guardian: args.guardian,
        mint,
        withdrawal_wallet: args.withdrawal_wallet,
        cap: args.cap,
        threshold: args.threshold,
        paused: false,
        rules_version: 1,
        period_anchor: args.period_anchor,
        period_length: args.period_length,
        period_index,
        period_used: 0,
        tracked_funds: 0,
        ever_funded: false,
        next_route: 0,
        next_claim: 0,
        pending_claim: None,
        guardian_leave_at: None,
        bumps,
    }
}
