//! Resigning, and what a stolen sender key or a hostile guardian can try.

mod support;

use allowance_vault::{
    LimitsChange, VaultError, LONG_DELAY_SECONDS as NOTICE, SHORT_DELAY_SECONDS,
};
use anchor_lang::prelude::Pubkey;
use solana_keypair::Keypair;
use solana_signer::Signer;
use support::*;

const LARGE: u64 = THRESHOLD + USDC;

fn scene() -> (World, Party) {
    let mut world = World::with_config();
    let p = world.party();
    (world, p)
}

#[test]
fn the_guardian_leaves_after_the_notice_and_anyone_can_finish() {
    let (mut world, p) = scene();
    world.resign(&p).unwrap();
    let a = world.allowance(&p.f);
    assert_eq!(a.guardian_leave_at, Some(NOW + NOTICE));
    assert_eq!(a.rules_version, 1);
    assert_vault_error(world.resign(&p), VaultError::AlreadyResigning);
    world.advance(NOTICE - 1);
    assert_vault_error(world.finish_resignation(&p), VaultError::ResignationNotDue);
    world.advance(1);
    world.finish_resignation(&p).unwrap();
    let a = world.allowance(&p.f);
    assert_eq!((a.guardian, a.guardian_leave_at), (None, None));
    assert_eq!(a.rules_version, 2);
    assert_vault_error(world.finish_resignation(&p), VaultError::NotResigning);
}

#[test]
fn only_the_guardian_can_take_the_notice_back() {
    let (mut world, p) = scene();
    assert_vault_error(world.cancel_resignation(&p), VaultError::NotResigning);
    world.resign(&p).unwrap();
    world.advance(NOTICE - 1);
    world.cancel_resignation(&p).unwrap();
    let a = world.allowance(&p.f);
    assert_eq!((a.guardian_leave_at, a.rules_version), (None, 1));
    assert_eq!(a.guardian, Some(p.guardian.pubkey()));
}

#[test]
fn nobody_else_resigns_or_cancels_a_resignation() {
    let (mut world, p) = scene();
    let other = world.party();
    let stranger = Keypair::new();
    let people = [&stranger, &p.spender, &p.f.sender, &other.guardian];
    for who in people {
        let ix = resign_ix(resign_accounts(&p, who.pubkey()));
        assert_vault_error(world.send_as(&p, ix, who), VaultError::NotGuardian);
    }
    world.resign(&p).unwrap();
    for who in people {
        let ix = cancel_resignation_ix(resign_accounts(&p, who.pubkey()));
        assert_vault_error(world.send_as(&p, ix, who), VaultError::NotGuardian);
    }
}

#[test]
fn a_guardian_does_nothing_after_the_leave_date() {
    let (mut world, p) = scene();
    world.resign(&p).unwrap();
    world.advance(NOTICE);
    world.queue_wallet(&p, Keypair::new().pubkey()).unwrap();
    assert_vault_error(
        world.cancel_change(&p, &p.guardian),
        VaultError::NotCanceller,
    );
    world.tighten(&p, lower_cap(CAP - 10)).unwrap();
    assert_vault_error(world.undo(&p), VaultError::NotGuardian);
    assert_vault_error(world.cancel_resignation(&p), VaultError::NotGuardian);
    assert_vault_error(world.resign(&p), VaultError::NotGuardian);
    assert_vault_error(
        world.request(&p, PARTNER, LARGE),
        VaultError::GuardianRequired,
    );
    world.request(&p, PARTNER, USDC).unwrap();
}

#[test]
fn a_waiting_claim_cannot_be_approved_or_rejected_after_the_leave_date() {
    let (mut world, p) = scene();
    world.resign(&p).unwrap();
    world.advance(NOTICE - 1);
    let n = world.requested(&p, PARTNER, LARGE);
    world.advance(1);
    assert_vault_error(world.approve(&p, n), VaultError::NotGuardian);
    assert_vault_error(world.reject(&p, n), VaultError::NotGuardian);
}

#[test]
fn the_guardian_counts_until_the_leave_date() {
    let (mut world, p) = scene();
    world.resign(&p).unwrap();
    world.advance(NOTICE - 1);
    let n = world.requested(&p, PARTNER, LARGE);
    world.approve(&p, n).unwrap();
}

#[test]
fn the_sender_cannot_block_a_resignation() {
    let (mut world, p) = scene();
    world.resign(&p).unwrap();
    let leave_at = world.allowance(&p.f).guardian_leave_at;
    world.tighten(&p, pause()).unwrap();
    world
        .queue_guardian(&p, Some(Keypair::new().pubkey()))
        .unwrap();
    world.cancel_change(&p, &p.f.sender).unwrap();
    world.queue_limits(&p, raise_cap(CAP + 1)).unwrap();
    world.advance(SHORT_DELAY_SECONDS);
    world.apply(&p).unwrap();
    assert_eq!(world.allowance(&p.f).guardian_leave_at, leave_at);
}

#[test]
fn a_replacement_stays_after_the_old_leave_date() {
    let (mut world, p) = scene();
    let b = Keypair::new().pubkey();
    world.resign(&p).unwrap();
    world.queue_guardian(&p, Some(b)).unwrap();
    world.advance(NOTICE);
    world.apply(&p).unwrap();
    world.advance(NOTICE);
    assert_vault_error(world.finish_resignation(&p), VaultError::NotResigning);
    let a = world.allowance(&p.f);
    assert_eq!((a.guardian, a.guardian_leave_at), (Some(b), None));
}

#[test]
fn a_queued_removal_no_longer_fits_once_the_guardian_left() {
    let (mut world, p) = scene();
    world.resign(&p).unwrap();
    world.queue_guardian(&p, None).unwrap();
    world.advance(NOTICE);
    world.finish_resignation(&p).unwrap();
    assert_vault_error(world.apply(&p), VaultError::NothingToChange);
    world.cancel_change(&p, &p.f.sender).unwrap();
}

#[test]
fn a_stolen_sender_key_cannot_hide_a_guardian_or_wallet_change() {
    for kind in [KINDS[2], KINDS[3]] {
        let (mut world, p) = scene();
        world.queue(&p, kind);
        let pending = world.lamports(change_address(p.f.allowance));
        world.tighten(&p, pause()).unwrap();
        world.disable(&p, PARTNER).unwrap();
        world.undo(&p).unwrap();
        assert_eq!(world.allowance(&p.f).queued, Some(kind));
        assert_eq!(world.lamports(change_address(p.f.allowance)), pending);
    }
    // And the wallet change is still the guardian's to stop.
    let (mut world, p) = scene();
    world.queue_wallet(&p, Keypair::new().pubkey()).unwrap();
    world.tighten(&p, pause()).unwrap();
    world.cancel_change(&p, &p.guardian).unwrap();
    assert!(world.nothing_queued(&p));
}

#[test]
fn a_stolen_sender_key_cannot_make_the_guardian_the_spender() {
    let (mut world, p) = scene();
    world.tighten(&p, revoke()).unwrap();
    let change = LimitsChange {
        spender: Some(p.guardian.pubkey()),
        ..no_limits()
    };
    assert_vault_error(
        world.queue_limits(&p, change),
        VaultError::GuardianNotIndependent,
    );
    // A guardian on notice is still recorded, so still not a spender.
    world.resign(&p).unwrap();
    world.advance(NOTICE);
    assert_vault_error(
        world.queue_limits(&p, change),
        VaultError::GuardianNotIndependent,
    );
}

#[test]
fn the_guardian_cancels_everything_but_a_guardian_change() {
    for kind in KINDS {
        let (mut world, p) = scene();
        world.queue(&p, kind);
        let result = world.cancel_change(&p, &p.guardian);
        if kind == allowance_vault::ChangeKind::Guardian {
            assert_vault_error(result, VaultError::NotSender);
            world.cancel_change(&p, &p.f.sender).unwrap();
        } else {
            result.unwrap();
        }
        assert!(world.nothing_queued(&p));
        assert_eq!(world.allowance(&p.f).rules_version, 1);
    }
}

#[test]
fn a_removal_is_not_the_guardians_to_cancel_or_undo_away() {
    let (mut world, p) = scene();
    world.queue_guardian(&p, None).unwrap();
    assert_vault_error(world.cancel_change(&p, &p.guardian), VaultError::NotSender);
    world.advance(NOTICE - 1);
    world.tighten(&p, pause()).unwrap();
    world.undo(&p).unwrap();
    assert_vault_error(world.undo(&p), VaultError::NothingToUndo);
    world.advance(1);
    world.apply(&p).unwrap();
    assert_eq!(world.allowance(&p.f).guardian, None);
    assert_vault_error(world.undo(&p), VaultError::NotGuardian);
}

#[test]
fn only_the_sender_and_the_current_guardian_cancel() {
    let (mut world, p) = scene();
    let other = world.party();
    world.queue_limits(&p, raise_cap(CAP + 1)).unwrap();
    let stranger = Keypair::new();
    for who in [&stranger, &p.spender, &other.guardian, &other.f.sender] {
        assert_vault_error(world.cancel_change(&p, who), VaultError::NotCanceller);
    }
    let mut accounts = cancel_change_accounts(&p, p.f.sender.pubkey());
    accounts.sender = Pubkey::new_unique();
    let ix = cancel_change_ix(accounts);
    assert_vault_error(world.send_as(&p, ix, &p.f.sender), VaultError::NotSender);
}

/// A wallet's key can hand the wallet to another program and take it back later.
fn reassign(world: &mut World, address: Pubkey) {
    let mut account = world.svm.get_account(&address).unwrap();
    account.owner = Pubkey::new_unique();
    world.svm.set_account(address, account).unwrap();
}

#[test]
fn a_stolen_sender_key_cannot_block_a_cancel_by_reassigning_the_wallet() {
    let (mut world, p) = scene();
    world.queue_wallet(&p, Keypair::new().pubkey()).unwrap();
    reassign(&mut world, p.f.sender.pubkey());
    world.cancel_change(&p, &p.guardian).unwrap();
    assert!(world.nothing_queued(&p));
}

#[test]
fn a_reassigned_sender_wallet_still_takes_rent_from_apply_and_undo() {
    for kind in [KINDS[0], KINDS[1], KINDS[3]] {
        let (mut world, p) = scene();
        world.queue(&p, kind);
        reassign(&mut world, p.f.sender.pubkey());
        world.advance(delay_of(kind));
        world.apply(&p).unwrap();
        assert!(world.nothing_queued(&p));
    }
    let (mut world, p) = scene();
    world.tighten(&p, pause()).unwrap();
    world.queue_limits(&p, raise_cap(CAP + 1)).unwrap();
    reassign(&mut world, p.f.sender.pubkey());
    world.undo(&p).unwrap();
}
