//! The program's one error enum.

use anchor_lang::prelude::*;

/// Every rule this program can refuse on. Codes are positional: only append.
#[error_code]
pub enum VaultError {
    #[msg("The guardian must not be the sender or the spender")]
    GuardianNotIndependent,
    #[msg("The default address cannot hold a role")]
    DefaultAddress,
    #[msg("The withdrawal wallet cannot be an account of this allowance")]
    WithdrawalWalletIsOwnAccount,
    #[msg("The period anchor cannot be in the future")]
    AnchorInFuture,
    #[msg("The period length is outside the allowed bounds")]
    PeriodLengthOutOfBounds,
    #[msg("The cap must be above zero and at most 1,000,000 USDC")]
    CapOutOfBounds,
    #[msg("The threshold cannot be above the cap")]
    ThresholdAboveCap,
    #[msg("The mint must have 6 decimals")]
    MintDecimals,
    #[msg("The rent reserve must end empty or rent-exempt")]
    ReserveNotRentExempt,
    #[msg("Only the sender of this allowance may do this")]
    NotSender,
    #[msg("Initial routes are only allowed before any funding or claim")]
    AllowanceAlreadyUsed,
    #[msg("An allowance has at most 16 routes")]
    TooManyRoutes,
    #[msg("The token account is for another mint")]
    WrongMint,
    #[msg("A route cannot pay into the vault")]
    DestinationIsVault,
    #[msg("A route cannot pay into an account the allowance owns")]
    DestinationOwnedByAllowance,
    #[msg("A partner route needs an attester")]
    AttesterRequired,
    #[msg("A wallet route cannot have an attester")]
    AttesterNotAllowed,
    #[msg("The amount must be above zero")]
    ZeroAmount,
    #[msg("The vault does not hold that much")]
    InsufficientVaultBalance,
    #[msg("Not the recorded withdrawal wallet")]
    WrongWithdrawalWallet,
    #[msg("Not the associated token account of the withdrawal wallet")]
    WrongWithdrawalAccount,
    #[msg("The withdrawal token account no longer belongs to the withdrawal wallet")]
    WithdrawalAccountReassigned,
    #[msg("The rent reserve does not hold that much")]
    InsufficientReserve,
    #[msg("The time is before the period anchor")]
    BeforePeriodAnchor,
    #[msg("A number went out of range")]
    MathOverflow,
    #[msg("The sender has to fund the allowance first")]
    FirstFundingNotSender,
    #[msg("Only the program's upgrade authority may do this")]
    NotUpgradeAuthority,
    #[msg("The sender has paused this allowance")]
    AllowancePaused,
    #[msg("Claims are paused for every allowance")]
    ProgramPaused,
    #[msg("Only the sender or the spender may do this")]
    NotClaimant,
    #[msg("Another claim is still pending")]
    ClaimPending,
    #[msg("A claim must take the next number")]
    ClaimNumberMismatch,
    #[msg("The route is disabled")]
    RouteInactive,
    #[msg("The amount is above what is left of the cap")]
    CapExceeded,
    #[msg("The funded amount does not cover this")]
    InsufficientTrackedFunds,
    #[msg("Above the threshold a guardian is needed")]
    GuardianRequired,
    #[msg("Only the guardian of this allowance may do this")]
    NotGuardian,
    #[msg("The claim is not in a state that allows this")]
    WrongClaimState,
    #[msg("The rules changed since the claim was made")]
    RulesChanged,
    #[msg("The claim has expired")]
    ClaimExpired,
    #[msg("The claim has not expired yet")]
    ClaimNotExpired,
    #[msg("The claim's terms differ from what was signed")]
    ClaimTermsMismatch,
    #[msg("Capture takes exactly the claim's amount")]
    ClaimAmountMismatch,
    #[msg("Only a partner route allows this")]
    NotPartnerRoute,
    #[msg("Only the route's attester may do this")]
    NotAttester,
    #[msg("A refund comes from the attester's own tokens")]
    RefundSourceNotAttesters,
    #[msg("Not the claim's route")]
    WrongRoute,
    #[msg("Not the route's destination")]
    WrongDestination,
    #[msg("The claim is of another allowance")]
    WrongAllowance,
    #[msg("A confirmed claim stays open for a while after release")]
    ClaimTooRecentToClose,
    #[msg("This would change nothing")]
    NothingToChange,
    #[msg("Only a stricter value applies at once")]
    NotStricter,
    #[msg("The queued change has to be passed in to be dropped")]
    PendingChangeRequired,
    #[msg("Another change is already queued")]
    ChangeAlreadyQueued,
    #[msg("The queued change is of another kind")]
    WrongChangeKind,
    #[msg("The queued change cannot apply yet")]
    ChangeNotDue,
    #[msg("Only the sender or the guardian may do this")]
    NotCanceller,
    #[msg("There is no tightening left to undo")]
    NothingToUndo,
    #[msg("The guardian is already resigning")]
    AlreadyResigning,
    #[msg("The guardian is not resigning")]
    NotResigning,
    #[msg("The resignation is not due yet")]
    ResignationNotDue,
    #[msg("A pause lasts above zero and at most the maximum")]
    PauseLengthOutOfBounds,
    #[msg("The next pause cannot be set yet")]
    PauseTooSoon,
    #[msg("No pause is running")]
    ProgramNotPaused,
    #[msg("Only the pause authority may do this")]
    NotPauseAuthority,
}
