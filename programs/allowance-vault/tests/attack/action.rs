//! What a random step says (picks relative to the current state), and what it resolves to.

use allowance_vault::{ChangeKind, LimitsChange, RouteKind, TightenArgs};
use anchor_lang::prelude::Pubkey;

/// One random step. `target` is the allowance it acts on.
#[derive(Clone, Debug)]
pub struct Step {
    pub act: Act,
    pub target: usize,
    pub who: Who,
    pub swap: Option<AccountSwap>,
}

impl Step {
    /// `act` by whoever may do it, with no account swapped.
    pub fn rightful(target: usize, act: Act) -> Self {
        Self {
            act,
            target,
            who: Who::Right,
            swap: None,
        }
    }
}

/// Accounts put in place of the right ones.
#[derive(Clone, Copy, Debug)]
pub enum AccountSwap {
    /// One account becomes the other allowance's; the value picks which.
    Foreign(u8),
    /// The mint, and the account the signer pays from, become another mint's. Every other account
    /// stays, so that the program's mint checks are what has to refuse it.
    WrongMint,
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

/// Which route of the target allowance.
#[derive(Clone, Copy, Debug)]
pub enum RoutePick {
    Any(u8),
    /// The one added last.
    Newest,
}

/// One of the three terms the guardian signs, given wrong.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Term {
    Amount,
    Route,
    Biller,
}

/// Lamports sent to a rent reserve.
#[derive(Clone, Copy, Debug)]
pub enum RentAmount {
    /// Too little to open an empty reserve.
    Dust(u16),
    Claim,
    Plenty(u16),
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
    /// The all-zero address.
    Default,
}

/// A destination for a new route.
#[derive(Clone, Copy, Debug)]
pub enum Payee {
    Partner,
    Wallet,
    OtherPartner,
    Stranger,
    OwnVault,
    /// A token account of the right mint owned by one of the allowance's addresses.
    OwnedBy(Own),
    /// The partner's account, of another mint.
    OtherMint,
    /// A wallet's address where a token account belongs.
    NotAToken,
}

/// An address of the allowance besides the vault.
#[derive(Clone, Copy, Debug)]
pub enum Own {
    Allowance,
    Reserve,
    Change,
}

/// The attester given with a new route.
#[derive(Clone, Copy, Debug)]
pub enum AttesterPick {
    /// Present on a partner route and absent on a wallet one.
    AsTheKindNeeds,
    TheOtherWayRound,
    /// The all-zero address.
    Default,
}

/// A withdrawal wallet to queue.
#[derive(Clone, Copy, Debug)]
pub enum WalletPick {
    Original,
    Spare,
    Stranger,
    OwnReserve,
    OwnAllowance,
    OwnVault,
    OwnChange,
    /// The all-zero address.
    Default,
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
    /// A plain system transfer to the rent reserve, which anyone can make.
    FundRent(RentAmount),
    AddRoute {
        kind: u8,
        payee: Payee,
        attester: AttesterPick,
    },
    Request {
        route: RoutePick,
        amount: Amount,
        as_sender: bool,
        number_off: u8,
        /// Fills the biller hash.
        biller: u8,
    },
    Approve {
        claim: ClaimPick,
        wrong: Option<Term>,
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
    DisableRoute(RoutePick),
    QueueLimits {
        cap: Option<Limit>,
        threshold: Option<Limit>,
        resume: bool,
        spender: Option<Candidate>,
    },
    QueueRoute {
        kind: u8,
        payee: Payee,
        attester: AttesterPick,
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
            Self::FundRent(_) => 30,
        }
    }
}

/// Every action, in the order of [`Act::index`].
pub const NAMES: [&str; 31] = [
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
    "fund rent",
];

/// The receipt the partner signs for a claim; each claim has its own.
pub fn receipt_of(claim: usize) -> [u8; 32] {
    [u8::try_from(claim % 251).unwrap(); 32]
}

/// A step with concrete values, as the model judges it.
#[derive(Clone, Copy, Debug)]
pub enum Intent {
    Fund(u64),
    DirectTransfer(u64),
    FundRent(u64),
    AddRoute(NewRoute),
    Request {
        route: usize,
        amount: u64,
        number: u64,
        biller: [u8; 32],
    },
    Approve {
        claim: usize,
        wrong: Option<Term>,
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
