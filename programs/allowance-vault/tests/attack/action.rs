//! What a random step says (picks relative to the current state), and what it resolves to.

use allowance_vault::{ChangeKind, LimitsChange, RouteKind, TightenArgs};
use anchor_lang::prelude::Pubkey;

/// One random step. `target` is the allowance it acts on.
#[derive(Clone, Debug)]
pub struct Step {
    pub act: Act,
    pub target: usize,
    pub who: Who,
    /// Replace one account with the other allowance's; the value picks which.
    pub foreign: Option<u8>,
}

impl Step {
    /// `act` by whoever may do it, with no account swapped.
    pub fn rightful(target: usize, act: Act) -> Self {
        Self {
            act,
            target,
            who: Who::Right,
            foreign: None,
        }
    }
}

/// Who signs.
#[derive(Clone, Copy, Debug)]
pub enum Who {
    /// Whoever the model says may do it now.
    Right,
    /// Any key of the cast, by index.
    Key(u8),
}

/// Which claim of the target allowance.
#[derive(Clone, Copy, Debug)]
pub enum ClaimPick {
    /// The pending one, or the newest.
    Current,
    Any(u8),
}

/// An amount, mostly at a limit.
#[derive(Clone, Copy, Debug)]
pub enum Amount {
    Zero,
    Small(u16),
    Threshold,
    AboveThreshold,
    LeftOfCap,
    OverCap,
    Tracked,
    OverTracked,
    Vault,
    OverVault,
}

/// A value for a new cap or threshold.
#[derive(Clone, Copy, Debug)]
pub enum Limit {
    Lower(u16),
    Same,
    Higher(u16),
    Zero,
}

/// A key that can be named as spender or guardian.
#[derive(Clone, Copy, Debug)]
pub enum Candidate {
    Spender,
    Guardian,
    Sender,
    Spare,
    Stranger,
}

/// A token account a new route may pay.
#[derive(Clone, Copy, Debug)]
pub enum Payee {
    Partner,
    Wallet,
    OtherPartner,
    Stranger,
    OwnVault,
}

/// A withdrawal wallet to queue.
#[derive(Clone, Copy, Debug)]
pub enum WalletPick {
    Original,
    Spare,
    Stranger,
    OwnReserve,
}

/// A moment to move the clock next to.
#[derive(Clone, Copy, Debug)]
pub enum Boundary {
    PeriodEnd,
    ClaimExpiry,
    ChangeDue,
    ResignationDue,
    UndoEnd,
    PauseEnd,
    CooldownEnd,
    CloseDue,
}

#[derive(Clone, Copy, Debug)]
pub enum Clock {
    Seconds(u16),
    Hours(u8),
    Days(u8),
    /// One second before, at, or one second after.
    Near(Boundary, i8),
}

/// An action with its values still relative to the state.
#[derive(Clone, Debug)]
pub enum Act {
    Fund(Amount),
    DirectTransfer(u16),
    AddRoute {
        kind: u8,
        payee: Payee,
        attester: bool,
    },
    Request {
        route: u8,
        amount: Amount,
        as_sender: bool,
        number_off: u8,
    },
    Approve {
        claim: ClaimPick,
        wrong_term: u8,
    },
    Reject(ClaimPick),
    Cancel(ClaimPick),
    Expire(ClaimPick),
    Capture {
        claim: ClaimPick,
        off: u8,
    },
    Confirm(ClaimPick),
    Fail(ClaimPick),
    Refund(ClaimPick),
    Close(ClaimPick),
    Withdraw(Amount),
    WithdrawRent(Option<u16>),
    Tighten {
        cap: Option<Limit>,
        threshold: Option<Limit>,
        pause: bool,
        revoke: bool,
    },
    DisableRoute(u8),
    QueueLimits {
        cap: Option<Limit>,
        threshold: Option<Limit>,
        resume: bool,
        spender: Option<Candidate>,
    },
    QueueRoute {
        kind: u8,
        payee: Payee,
        attester: bool,
    },
    QueueGuardian(Option<Candidate>),
    QueueWallet(WalletPick),
    /// `None` applies what is queued.
    Apply(Option<u8>),
    CancelChange {
        by_guardian: bool,
    },
    Undo,
    Resign,
    CancelResignation,
    FinishResignation,
    SetPause(u32),
    LiftPause,
    Advance(Clock),
}

impl Act {
    pub fn name(&self) -> &'static str {
        NAMES[self.index()]
    }

    fn index(&self) -> usize {
        match self {
            Self::Fund(_) => 0,
            Self::DirectTransfer(_) => 1,
            Self::AddRoute { .. } => 2,
            Self::Request { .. } => 3,
            Self::Approve { .. } => 4,
            Self::Reject(_) => 5,
            Self::Cancel(_) => 6,
            Self::Expire(_) => 7,
            Self::Capture { .. } => 8,
            Self::Confirm(_) => 9,
            Self::Fail(_) => 10,
            Self::Refund(_) => 11,
            Self::Close(_) => 12,
            Self::Withdraw(_) => 13,
            Self::WithdrawRent(_) => 14,
            Self::Tighten { .. } => 15,
            Self::DisableRoute(_) => 16,
            Self::QueueLimits { .. } => 17,
            Self::QueueRoute { .. } => 18,
            Self::QueueGuardian(_) => 19,
            Self::QueueWallet(_) => 20,
            Self::Apply(_) => 21,
            Self::CancelChange { .. } => 22,
            Self::Undo => 23,
            Self::Resign => 24,
            Self::CancelResignation => 25,
            Self::FinishResignation => 26,
            Self::SetPause(_) => 27,
            Self::LiftPause => 28,
            Self::Advance(_) => 29,
        }
    }
}

/// Every action, in the order of [`Act::index`].
pub const NAMES: [&str; 30] = [
    "fund",
    "direct transfer",
    "add initial route",
    "request",
    "approve",
    "reject",
    "cancel",
    "expire",
    "capture",
    "confirm",
    "fail",
    "refund",
    "close",
    "withdraw",
    "withdraw rent",
    "tighten",
    "disable route",
    "queue limits",
    "queue route",
    "queue guardian",
    "queue wallet",
    "apply",
    "cancel change",
    "undo",
    "resign",
    "take back resignation",
    "finish resignation",
    "set program pause",
    "lift program pause",
    "advance clock",
];

/// A step with concrete values, as the model judges it.
#[derive(Clone, Copy, Debug)]
pub enum Intent {
    Fund(u64),
    DirectTransfer(u64),
    AddRoute(NewRoute),
    Request {
        route: usize,
        amount: u64,
        number: u64,
    },
    Approve {
        claim: usize,
        terms_match: bool,
    },
    Reject(usize),
    Cancel(usize),
    Expire(usize),
    Capture {
        claim: usize,
        amount: u64,
    },
    Confirm(usize),
    Fail(usize),
    Refund(usize),
    Close(usize),
    Withdraw(u64),
    WithdrawRent(Option<u64>),
    Tighten(TightenArgs),
    DisableRoute(usize),
    QueueLimits(LimitsChange),
    QueueRoute(NewRoute),
    QueueGuardian(Option<Pubkey>),
    QueueWallet(Pubkey),
    Apply(ChangeKind),
    CancelChange,
    Undo,
    Resign,
    CancelResignation,
    FinishResignation,
    SetPause(i64),
    LiftPause,
    Advance(i64),
}

#[derive(Clone, Copy, Debug)]
pub struct NewRoute {
    pub kind: RouteKind,
    pub destination: Pubkey,
    pub attester: Option<Pubkey>,
}
