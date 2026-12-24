//! Making the rules stricter takes effect at once, and nothing looser does.

mod support;

use allowance_vault::{TightenArgs, VaultError};
use anchor_lang::error::ErrorCode;
use solana_keypair::Keypair;
use solana_signer::Signer;
use support::*;

fn scene() -> (World, Party) {
    let mut world = World::with_config();
    let p = world.party();
    (world, p)
}

#[test]
fn each_field_alone_tightens_at_once() {
    let (mut world, p) = scene();
    world.tighten(&p, lower_cap(CAP - 1)).unwrap();
    let a = world.allowance(&p.f);
    assert_eq!((a.cap, a.rules_version), (CAP - 1, 2));
    let threshold = TightenArgs {
        threshold: Some(THRESHOLD - 1),
        ..Default::default()
    };
    world.tighten(&p, threshold).unwrap();
    let a = world.allowance(&p.f);
    assert_eq!((a.threshold, a.rules_version), (THRESHOLD - 1, 3));
    world.tighten(&p, pause()).unwrap();
    let a = world.allowance(&p.f);
    assert_eq!((a.paused, a.rules_version), (true, 4));
    world.tighten(&p, revoke()).unwrap();
    let a = world.allowance(&p.f);
    assert_eq!((a.spender, a.rules_version), (None, 5));
}

#[test]
fn looser_values_are_refused_even_next_to_stricter_ones() {
    let (mut world, p) = scene();
    let looser = [
        lower_cap(CAP + 1),
        TightenArgs {
            threshold: Some(THRESHOLD + 1),
            ..Default::default()
        },
        TightenArgs {
            cap: Some(CAP + 1),
            pause: true,
            revoke_spender: true,
            ..Default::default()
        },
        TightenArgs {
            cap: Some(CAP - 1),
            threshold: Some(THRESHOLD + 1),
            ..Default::default()
        },
    ];
    for args in looser {
        assert_vault_error(world.tighten(&p, args), VaultError::NotStricter);
    }
    assert_eq!(world.allowance(&p.f).rules_version, 1);
}

#[test]
fn equal_values_alone_are_refused() {
    let (mut world, p) = scene();
    let equal = TightenArgs {
        cap: Some(CAP),
        threshold: Some(THRESHOLD),
        ..Default::default()
    };
    assert_vault_error(world.tighten(&p, equal), VaultError::NotStricter);
    assert_vault_error(
        world.tighten(&p, TightenArgs::default()),
        VaultError::NotStricter,
    );
    world.tighten(&p, pause()).unwrap();
    assert_vault_error(world.tighten(&p, pause()), VaultError::NotStricter);
    world.tighten(&p, revoke()).unwrap();
    assert_vault_error(world.tighten(&p, revoke()), VaultError::NotStricter);
    let equal_and_stricter = TightenArgs {
        cap: Some(CAP),
        threshold: Some(THRESHOLD - 1),
        pause: true,
        revoke_spender: true,
    };
    world.tighten(&p, equal_and_stricter).unwrap();
}

#[test]
fn tightened_values_stay_within_bounds() {
    let (mut world, p) = scene();
    assert_vault_error(
        world.tighten(&p, lower_cap(THRESHOLD - 1)),
        VaultError::ThresholdAboveCap,
    );
    let nothing = TightenArgs {
        cap: Some(0),
        threshold: Some(0),
        ..Default::default()
    };
    assert_vault_error(world.tighten(&p, nothing), VaultError::CapOutOfBounds);
}

#[test]
fn only_the_sender_tightens_or_disables() {
    let (mut world, p) = scene();
    let other = world.party();
    let stranger = Keypair::new();
    for who in [&stranger, &p.spender, &p.guardian, &other.f.sender] {
        let mut accounts = tighten_accounts(&p);
        accounts.sender = who.pubkey();
        let ix = tighten_ix(accounts, pause());
        assert_vault_error(world.send_as(&p, ix, who), VaultError::NotSender);
        let mut accounts = disable_accounts(&p, PARTNER);
        accounts.sender = who.pubkey();
        let ix = disable_ix(accounts);
        assert_vault_error(world.send_as(&p, ix, who), VaultError::NotSender);
    }
}

#[test]
fn a_disabled_route_stays_disabled() {
    let (mut world, p) = scene();
    world.disable(&p, PARTNER).unwrap();
    assert!(!world.route(route_address(p.f.allowance, PARTNER)).active);
    let a = world.allowance(&p.f);
    assert_eq!((a.rules_version, a.undo), (2, None));
    assert_vault_error(world.disable(&p, PARTNER), VaultError::RouteInactive);
    assert_vault_error(world.request(&p, PARTNER, USDC), VaultError::RouteInactive);
}

#[test]
fn another_allowances_route_cannot_be_disabled() {
    let (mut world, p) = scene();
    let other = world.party();
    let mut accounts = disable_accounts(&p, PARTNER);
    accounts.route = route_address(other.f.allowance, PARTNER);
    let ix = disable_ix(accounts);
    assert_anchor_error(
        world.send_as(&p, ix, &p.f.sender),
        ErrorCode::ConstraintSeeds,
    );
}

#[test]
fn the_account_of_a_queued_change_cannot_be_swapped_to_keep_it() {
    let (mut world, p) = scene();
    let other = world.party();
    world.queue(&p, KINDS[0]);
    let mut accounts = tighten_accounts(&p);
    accounts.pending_change = change_address(other.f.allowance);
    let ix = tighten_ix(accounts, pause());
    assert_anchor_error(
        world.send_as(&p, ix, &p.f.sender),
        ErrorCode::ConstraintSeeds,
    );
    let mut accounts = disable_accounts(&p, PARTNER);
    accounts.pending_change = change_address(other.f.allowance);
    let ix = disable_ix(accounts);
    assert_anchor_error(
        world.send_as(&p, ix, &p.f.sender),
        ErrorCode::ConstraintSeeds,
    );
}

#[test]
fn a_change_that_just_vanished_does_not_stop_an_emergency_pause() {
    for kind in KINDS {
        let (mut world, p) = scene();
        world.queue(&p, kind);
        let signed_before = tighten_ix(tighten_accounts(&p), pause());
        world.cancel_change(&p, &p.f.sender).unwrap();
        world.send_as(&p, signed_before, &p.f.sender).unwrap();
        assert!(world.allowance(&p.f).paused);
    }
}
