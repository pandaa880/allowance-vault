//! Rules shared by the instructions that change rules, so each exists once.

use anchor_lang::{prelude::*, solana_program::system_program};

use crate::{constants::*, error::VaultError, state::*};

/// Makes every claim made so far unusable. The version only goes up.
///
/// # Errors
/// Fails on overflow.
pub fn raise_version(allowance: &mut Allowance) -> Result<()> {
    allowance.rules_version = allowance
        .rules_version
        .checked_add(1)
        .ok_or(VaultError::MathOverflow)?;
    Ok(())
}

/// # Errors
/// Fails unless `0 < cap <= MAX_CAP` and `threshold <= cap`.
pub fn check_limits(cap: u64, threshold: u64) -> Result<()> {
    require!(cap > 0 && cap <= MAX_CAP, VaultError::CapOutOfBounds);
    require!(threshold <= cap, VaultError::ThresholdAboveCap);
    Ok(())
}

/// A guardian who is also the one asking, or the one setting the rules, guards nothing.
///
/// # Errors
/// Fails if the guardian is the sender or the spender.
pub fn check_independent(
    guardian: Option<Pubkey>,
    sender: Pubkey,
    spender: Option<Pubkey>,
) -> Result<()> {
    if let Some(guardian) = guardian {
        require!(
            guardian != sender && spender != Some(guardian),
            VaultError::GuardianNotIndependent
        );
    }
    Ok(())
}

/// The addresses of one allowance. USDC in a token account owned by any of them could never leave.
pub fn own_addresses(allowance: Pubkey) -> [Pubkey; 4] {
    let derive =
        |seed: &[u8]| Pubkey::find_program_address(&[seed, allowance.as_ref()], &crate::ID).0;
    [
        allowance,
        derive(VAULT_SEED),
        derive(RENT_SEED),
        derive(CHANGE_SEED),
    ]
}

/// # Errors
/// Fails for the default address and for an address of the allowance itself.
pub fn check_withdrawal_wallet(wallet: Pubkey, allowance: Pubkey) -> Result<()> {
    require!(wallet != Pubkey::default(), VaultError::DefaultAddress);
    require!(
        !own_addresses(allowance).contains(&wallet),
        VaultError::WithdrawalWalletIsOwnAccount
    );
    Ok(())
}

/// Everything a new route has to satisfy, checked when it is added, queued and applied.
///
/// # Errors
/// Fails for a destination of another mint or of the allowance, for a wrong attester and at the
/// route limit.
pub fn check_new_route(
    allowance: &Account<Allowance>,
    destination: Pubkey,
    destination_mint: Pubkey,
    destination_owner: Pubkey,
    kind: RouteKind,
    attester: Option<Pubkey>,
) -> Result<()> {
    let own = own_addresses(allowance.key());
    require!(destination_mint == allowance.mint, VaultError::WrongMint);
    require!(destination != own[1], VaultError::DestinationIsVault);
    require!(
        !own.contains(&destination_owner),
        VaultError::DestinationOwnedByAllowance
    );
    require!(allowance.next_route < MAX_ROUTES, VaultError::TooManyRoutes);
    require!(
        attester != Some(Pubkey::default()),
        VaultError::DefaultAddress
    );
    if kind.is_partner() {
        require!(attester.is_some(), VaultError::AttesterRequired);
    } else {
        require!(attester.is_none(), VaultError::AttesterNotAllowed);
    }
    Ok(())
}

/// Checks a change of limits against the allowance as it is now, when queued and when applied.
///
/// # Errors
/// Fails if it changes nothing, breaks a bound or makes the guardian the spender.
pub fn check_limits_change(allowance: &Allowance, change: &LimitsChange) -> Result<()> {
    let changes = change.cap.is_some_and(|cap| cap != allowance.cap)
        || change.threshold.is_some_and(|t| t != allowance.threshold)
        || (change.resume && allowance.paused)
        || change
            .spender
            .is_some_and(|spender| allowance.spender != Some(spender));
    require!(changes, VaultError::NothingToChange);
    check_limits(
        change.cap.unwrap_or(allowance.cap),
        change.threshold.unwrap_or(allowance.threshold),
    )?;
    require!(
        change.spender != Some(Pubkey::default()),
        VaultError::DefaultAddress
    );
    // The recorded guardian, resigning or not: until removed they are still written here.
    check_independent(
        allowance.guardian,
        allowance.sender,
        change.spender.or(allowance.spender),
    )
}

/// # Errors
/// Fails if it changes nothing or the new guardian is not independent.
pub fn check_guardian_change(allowance: &Allowance, guardian: Option<Pubkey>) -> Result<()> {
    require!(guardian != allowance.guardian, VaultError::NothingToChange);
    require!(
        guardian != Some(Pubkey::default()),
        VaultError::DefaultAddress
    );
    check_independent(guardian, allowance.sender, allowance.spender)
}

/// Removing or replacing a guardian waits longer than adding one.
pub fn guardian_delay(allowance: &Allowance) -> i64 {
    if allowance.guardian.is_some() {
        LONG_DELAY_SECONDS
    } else {
        SHORT_DELAY_SECONDS
    }
}

/// # Errors
/// Fails before the change is due.
pub fn require_due(pending: &PendingChange, now: i64) -> Result<()> {
    require!(now >= pending.applies_at, VaultError::ChangeNotDue);
    Ok(())
}

/// What every applied change does besides changing its values: it frees the slot, ends the undo
/// and kills claims made under the old rules.
///
/// # Errors
/// Fails on overflow.
pub fn finish_apply(allowance: &mut Allowance) -> Result<()> {
    allowance.queued = None;
    allowance.undo = None;
    raise_version(allowance)
}

/// Frees the slot if a tightening has to drop what is queued, and says what was dropped. The
/// caller then closes the account with [`close_change`].
pub fn drop_queued(allowance: &mut Allowance) -> Option<ChangeKind> {
    let dropped = allowance
        .queued
        .filter(|kind| kind.is_dropped_by_tightening());
    if dropped.is_some() {
        allowance.queued = None;
    }
    dropped
}

/// Closes a dropped change and returns its lamports to the sender. Call it last: a self-call must
/// not run between moving lamports and returning.
///
/// # Errors
/// Fails if the account does not hold a change of ours.
pub fn close_change(change: &AccountInfo, sender: &AccountInfo) -> Result<()> {
    require_keys_eq!(
        *change.owner,
        crate::ID,
        ErrorCode::AccountOwnedByWrongProgram
    );
    let total = sender
        .lamports()
        .checked_add(change.lamports())
        .ok_or(VaultError::MathOverflow)?;
    **sender.try_borrow_mut_lamports()? = total;
    **change.try_borrow_mut_lamports()? = 0;
    change.assign(&system_program::ID);
    change.resize(0)?;
    Ok(())
}

/// Keeps the limits from before a tightening, unless a window is already open: a later tightening
/// neither restarts it nor replaces what it restores.
///
/// # Errors
/// Fails on overflow.
pub fn take_snapshot(allowance: &mut Allowance, before: UndoSnapshot) -> Result<()> {
    let live = match allowance.undo {
        Some(snapshot) => is_live(&snapshot, before.taken_at)?,
        None => false,
    };
    if !live {
        allowance.undo = Some(before);
    }
    Ok(())
}

/// Whether the snapshot can still be used; not at the end of the window.
///
/// # Errors
/// Fails on overflow.
pub fn is_live(snapshot: &UndoSnapshot, now: i64) -> Result<bool> {
    Ok(now < after(snapshot.taken_at, UNDO_WINDOW_SECONDS)?)
}

/// `time + delay`, checked.
///
/// # Errors
/// Fails on overflow.
pub fn after(time: i64, delay: i64) -> Result<i64> {
    Ok(time.checked_add(delay).ok_or(VaultError::MathOverflow)?)
}
