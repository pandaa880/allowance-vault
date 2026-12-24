//! The guardian's undo: once, within the window, and only the limits.

mod support;

use allowance_vault::{
    LimitsChange, UndoSnapshot, VaultError, LONG_DELAY_SECONDS, SHORT_DELAY_SECONDS,
    UNDO_WINDOW_SECONDS as WINDOW,
};
use solana_keypair::Keypair;
use solana_signer::Signer;
use support::*;

fn scene() -> (World, Party) {
    let mut world = World::with_config();
    let p = world.party();
    (world, p)
}

fn limits(world: &World, p: &Party) -> (u64, u64, bool) {
    let a = world.allowance(&p.f);
    (a.cap, a.threshold, a.paused)
}

#[test]
fn undo_restores_the_limits_once_and_raises_the_version() {
    let (mut world, p) = scene();
    let args = allowance_vault::TightenArgs {
        cap: Some(CAP - 10),
        threshold: Some(THRESHOLD - 10),
        pause: true,
        revoke_spender: false,
    };
    world.tighten(&p, args).unwrap();
    let kept = UndoSnapshot {
        cap: CAP,
        threshold: THRESHOLD,
        paused: false,
        taken_at: NOW,
    };
    assert_eq!(world.allowance(&p.f).undo, Some(kept));
    world.undo(&p).unwrap();
    assert_eq!(limits(&world, &p), (CAP, THRESHOLD, false));
    let a = world.allowance(&p.f);
    assert_eq!((a.undo, a.rules_version), (None, 3));
    assert_vault_error(world.undo(&p), VaultError::NothingToUndo);
}

#[test]
fn a_later_tightening_neither_replaces_nor_restarts_the_window() {
    let (mut world, p) = scene();
    world.tighten(&p, lower_cap(CAP - 10)).unwrap();
    world.advance(3 * WINDOW_DAY);
    world.tighten(&p, pause()).unwrap();
    assert_eq!(world.allowance(&p.f).undo.map(|u| u.taken_at), Some(NOW));
    world.advance(3 * WINDOW_DAY);
    world.undo(&p).unwrap();
    assert_eq!(limits(&world, &p), (CAP, THRESHOLD, false));
}

#[test]
fn a_tightening_after_the_window_starts_a_fresh_one() {
    let (mut world, p) = scene();
    world.tighten(&p, lower_cap(CAP - 10)).unwrap();
    world.advance(30 * WINDOW_DAY);
    world.tighten(&p, lower_cap(CAP - 20)).unwrap();
    world.undo(&p).unwrap();
    assert_eq!(world.allowance(&p.f).cap, CAP - 10);
}

#[test]
fn undo_is_possible_until_but_not_at_the_end_of_the_window() {
    let (mut world, p) = scene();
    world.tighten(&p, pause()).unwrap();
    world.advance(3 * WINDOW_DAY);
    world.tighten(&p, lower_cap(CAP - 10)).unwrap();
    world.set_time(NOW + WINDOW);
    assert_vault_error(world.undo(&p), VaultError::NothingToUndo);
    world.set_time(NOW + WINDOW - 1);
    world.undo(&p).unwrap();
}

#[test]
fn after_an_undo_the_next_tightening_starts_fresh() {
    let (mut world, p) = scene();
    world.tighten(&p, lower_cap(CAP - 10)).unwrap();
    world.undo(&p).unwrap();
    world.advance(WINDOW_DAY);
    world.tighten(&p, lower_cap(CAP - 20)).unwrap();
    let undo = world.allowance(&p.f).undo.unwrap();
    assert_eq!((undo.cap, undo.taken_at), (CAP, NOW + WINDOW_DAY));
}

#[test]
fn revoking_and_disabling_take_no_snapshot_and_are_not_restored() {
    let (mut world, p) = scene();
    world.tighten(&p, revoke()).unwrap();
    world.disable(&p, PARTNER).unwrap();
    assert_eq!(world.allowance(&p.f).undo, None);
    assert_vault_error(world.undo(&p), VaultError::NothingToUndo);

    let both = allowance_vault::TightenArgs {
        cap: Some(CAP - 10),
        ..Default::default()
    };
    world.tighten(&p, both).unwrap();
    world.undo(&p).unwrap();
    assert_eq!(world.allowance(&p.f).cap, CAP);
    assert_eq!(world.allowance(&p.f).spender, None);
    assert!(!world.route(route_address(p.f.allowance, PARTNER)).active);
}

#[test]
fn a_spender_revoked_with_the_cap_stays_revoked() {
    let (mut world, p) = scene();
    let args = allowance_vault::TightenArgs {
        cap: Some(CAP - 10),
        revoke_spender: true,
        ..Default::default()
    };
    world.tighten(&p, args).unwrap();
    world.undo(&p).unwrap();
    let a = world.allowance(&p.f);
    assert_eq!((a.cap, a.spender), (CAP, None));
}

#[test]
fn any_applied_change_ends_the_undo() {
    for kind in KINDS {
        let (mut world, p) = scene();
        if kind.is_dropped_by_tightening() {
            world.tighten(&p, lower_cap(CAP - 10)).unwrap();
            world.queue(&p, kind);
        } else {
            world.queue(&p, kind);
            world.advance(LONG_DELAY_SECONDS - 1);
            world.tighten(&p, lower_cap(CAP - 10)).unwrap();
        }
        world.advance(if kind.is_dropped_by_tightening() {
            SHORT_DELAY_SECONDS
        } else {
            1
        });
        world.apply(&p).unwrap();
        assert_eq!(world.allowance(&p.f).undo, None, "{kind:?}");
    }
}

#[test]
fn a_new_guardian_cannot_undo_an_earlier_tightening() {
    let (mut world, mut p) = scene();
    let new = Keypair::new();
    world.queue_guardian(&p, Some(new.pubkey())).unwrap();
    world.advance(LONG_DELAY_SECONDS - 1);
    world.tighten(&p, lower_cap(CAP - 10)).unwrap();
    world.advance(1);
    world.apply(&p).unwrap();
    p.guardian = new;
    assert_vault_error(world.undo(&p), VaultError::NothingToUndo);
}

#[test]
fn a_finished_resignation_ends_the_undo() {
    let (mut world, p) = scene();
    world.resign(&p).unwrap();
    world.advance(LONG_DELAY_SECONDS - 1);
    world.tighten(&p, lower_cap(CAP - 10)).unwrap();
    world.advance(1);
    world.finish_resignation(&p).unwrap();
    assert_eq!(world.allowance(&p.f).undo, None);
}

#[test]
fn only_the_guardian_of_this_allowance_undoes() {
    let (mut world, p) = scene();
    let other = world.party();
    world.tighten(&p, pause()).unwrap();
    let stranger = Keypair::new();
    for who in [&stranger, &p.spender, &p.f.sender, &other.guardian] {
        let ix = undo_ix(undo_accounts(&p, who.pubkey()));
        assert_vault_error(world.send_as(&p, ix, who), VaultError::NotGuardian);
    }
}

#[test]
fn an_undo_drops_a_queued_change() {
    let (mut world, p) = scene();
    world.tighten(&p, lower_cap(CAP - 10)).unwrap();
    let change = LimitsChange {
        threshold: Some(0),
        ..no_limits()
    };
    world.queue_limits(&p, change).unwrap();
    world.undo(&p).unwrap();
    assert!(world.nothing_queued(&p));
}

#[test]
fn the_window_ends_the_same_second_for_undoing_and_for_a_new_snapshot() {
    for (wait, restored) in [(WINDOW - 1, CAP), (WINDOW, CAP - 10)] {
        let (mut world, p) = scene();
        world.tighten(&p, lower_cap(CAP - 10)).unwrap();
        world.advance(wait);
        world.tighten(&p, lower_cap(CAP - 20)).unwrap();
        world.undo(&p).unwrap();
        assert_eq!(world.allowance(&p.f).cap, restored);
    }
}

#[test]
fn a_queued_raise_cannot_outlive_a_tightening() {
    let (mut world, p) = scene();
    world.queue_limits(&p, raise_cap(CAP * 2)).unwrap();
    let apply = world.apply_instruction(&p, allowance_vault::ChangeKind::Limits);
    world.tighten(&p, lower_cap(CAP - 10)).unwrap();
    world.advance(SHORT_DELAY_SECONDS);
    assert_anchor_error(
        world.send(&[apply], &[&p.relayer]),
        anchor_lang::error::ErrorCode::AccountNotInitialized,
    );
    assert_eq!(world.allowance(&p.f).cap, CAP - 10);
}
