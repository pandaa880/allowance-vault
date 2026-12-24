//! Family Allowance Vault: a sender's USDC under rules the program enforces (ADR 0016).

pub mod constants;
pub mod error;
pub mod events;
pub mod instructions;
pub mod period;
pub mod reserve;
pub mod state;

use anchor_lang::prelude::*;

pub use constants::*;
pub use error::VaultError;
pub use instructions::*;
pub use state::*;

declare_id!("AJmNcddG2C9hrjU2Sz76yYtJfWGXsCPoZzYLJahMkus9");

/// Instruction entry points. The rules live in `instructions/`.
#[program]
pub mod allowance_vault {
    use super::*;

    /// Creates an allowance with its vault and rent reserve.
    pub fn create_allowance(
        ctx: Context<CreateAllowance>,
        args: CreateAllowanceArgs,
    ) -> Result<()> {
        handle_create_allowance(ctx, args)
    }

    /// Adds a route while the allowance has never been used.
    pub fn add_initial_route(ctx: Context<AddInitialRoute>, args: AddRouteArgs) -> Result<()> {
        handle_add_initial_route(ctx, args)
    }

    /// Moves USDC from the funder into the vault.
    pub fn fund(ctx: Context<Fund>, amount: u64) -> Result<()> {
        handle_fund(ctx, amount)
    }

    /// Returns USDC to the recorded withdrawal wallet.
    pub fn withdraw(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
        handle_withdraw(ctx, amount)
    }

    /// Returns SOL from the rent reserve to the sender.
    pub fn withdraw_rent(ctx: Context<WithdrawRent>, amount: Option<u64>) -> Result<()> {
        handle_withdraw_rent(ctx, amount)
    }
}
