//! Looser rules wait, and are checked again when they apply.

mod support;

use allowance_vault::{
    ChangeKind, LimitsChange, PendingChange, Route, RouteKind, VaultError, LONG_DELAY_SECONDS,
    MAX_CAP, SHORT_DELAY_SECONDS,
};
use anchor_lang::{error::ErrorCode, prelude::Pubkey};
use solana_keypair::Keypair;
use solana_signer::Signer;
use support::*;

fn scene() -> (World, Party) {
    let mut world = World::with_config();
    let p = world.party();
    (world, p)
}

fn new_key() -> Pubkey {
    Keypair::new().pubkey()
}

#[test]
fn each_kind_applies_at_its_due_time_and_only_once() {
    for kind in KINDS {
        let (mut world, p) = scene();
        world.queue(&p, kind);
        let pending: PendingChange = world.read(change_address(p.f.allowance));
        assert_eq!(pending.queued_at, NOW);
        assert_eq!(pending.applies_at, NOW + delay_of(kind), "{kind:?}");
        let ix = world.apply_instruction(&p, kind);
        world.advance(delay_of(kind) - 1);
        assert_vault_error(
            world.send(std::slice::from_ref(&ix), &[&p.relayer]),
            VaultError::ChangeNotDue,
        );
        world.advance(1);
        world
            .send(std::slice::from_ref(&ix), &[&p.relayer])
            .unwrap();
        assert!(world.nothing_queued(&p));
        assert_eq!(world.allowance(&p.f).rules_version, 2);
        assert_anchor_error(
            world.send(&[ix], &[&p.relayer]),
            ErrorCode::AccountNotInitialized,
        );
    }
}

#[test]
fn applied_values_are_the_queued_ones() {
    let (mut world, p) = scene();
    world.tighten(&p, pause()).unwrap();
    let spender = new_key();
    let change = LimitsChange {
        cap: Some(CAP + 5),
        // Mixed: a lower threshold may travel with looser values.
        threshold: Some(THRESHOLD - 5),
        resume: true,
        spender: Some(spender),
    };
    world.queue_limits(&p, change).unwrap();
    world.advance(SHORT_DELAY_SECONDS);
    world.apply(&p).unwrap();
    let a = world.allowance(&p.f);
    assert_eq!((a.cap, a.threshold), (CAP + 5, THRESHOLD - 5));
    assert_eq!((a.paused, a.spender), (false, Some(spender)));

    let guardian = new_key();
    world.queue_guardian(&p, Some(guardian)).unwrap();
    world.advance(LONG_DELAY_SECONDS);
    world.apply(&p).unwrap();
    assert_eq!(world.allowance(&p.f).guardian, Some(guardian));

    let wallet = new_key();
    world.queue_wallet(&p, wallet).unwrap();
    world.advance(LONG_DELAY_SECONDS);
    world.apply(&p).unwrap();
    assert_eq!(world.allowance(&p.f).withdrawal_wallet, wallet);

    let destination = world.destination(p.f.mint);
    let attester = new_key();
    world
        .queue_route(&p, RouteKind::Mtss, destination, Some(attester))
        .unwrap();
    world.advance(SHORT_DELAY_SECONDS);
    world.apply(&p).unwrap();
    let route = world.route(route_address(p.f.allowance, 3));
    assert_eq!(route.allowance, p.f.allowance);
    assert_eq!((route.number, route.kind), (3, RouteKind::Mtss));
    assert_eq!(route.destination, destination);
    assert_eq!((route.attester, route.active), (Some(attester), true));
    assert_eq!(world.allowance(&p.f).next_route, 4);
}

#[test]
fn only_one_change_waits_so_nothing_can_be_combined() {
    for first in KINDS {
        for second in KINDS {
            let (mut world, p) = scene();
            world.queue(&p, first);
            let result = match second {
                ChangeKind::Limits => world.queue_limits(&p, raise_cap(CAP + 2)),
                ChangeKind::Route => {
                    let destination = world.destination(p.f.mint);
                    world.queue_route(&p, RouteKind::Wallet, destination, None)
                }
                ChangeKind::Guardian => world.queue_guardian(&p, None),
                ChangeKind::WithdrawalWallet => world.queue_wallet(&p, new_key()),
            };
            // The System program's "account already in use".
            assert_code(result, 0);
            assert_eq!(world.allowance(&p.f).queued, Some(first));
        }
    }
}

#[test]
fn only_the_sender_queues() {
    let (mut world, p) = scene();
    let other = world.party();
    let destination = world.destination(p.f.mint);
    let stranger = world.funded_keypair();
    world.airdrop(p.spender.pubkey());
    world.airdrop(p.guardian.pubkey());
    for who in [&stranger, &p.spender, &p.guardian, &other.f.sender] {
        let mut accounts = queue_accounts(&p);
        accounts.sender = who.pubkey();
        let ix = queue_limits_ix(accounts, raise_cap(CAP + 1));
        assert_vault_error(world.send_as(&p, ix, who), VaultError::NotSender);
        let mut accounts = queue_accounts(&p);
        accounts.sender = who.pubkey();
        let ix = queue_guardian_ix(accounts, None);
        assert_vault_error(world.send_as(&p, ix, who), VaultError::NotSender);
        let mut accounts = queue_accounts(&p);
        accounts.sender = who.pubkey();
        let ix = queue_wallet_ix(accounts, new_key());
        assert_vault_error(world.send_as(&p, ix, who), VaultError::NotSender);
        let mut accounts = queue_route_accounts(&p, destination);
        accounts.sender = who.pubkey();
        let args = allowance_vault::AddRouteArgs {
            kind: RouteKind::Wallet,
            attester: None,
        };
        let ix = queue_route_ix(accounts, args);
        assert_vault_error(world.send_as(&p, ix, who), VaultError::NotSender);
    }
}

#[test]
fn a_change_of_another_allowance_cannot_be_applied_here() {
    for kind in KINDS {
        let (mut world, p) = scene();
        let other = world.party();
        world.queue(&p, kind);
        world.queue(&other, kind);
        world.advance(delay_of(kind));
        let mut ix = world.apply_instruction(&p, kind);
        for meta in &mut ix.accounts {
            if meta.pubkey == change_address(p.f.allowance) {
                meta.pubkey = change_address(other.f.allowance);
            }
        }
        assert_anchor_error(world.send(&[ix], &[&p.relayer]), ErrorCode::ConstraintSeeds);
    }
}

#[test]
fn the_rent_of_a_change_goes_only_to_the_sender() {
    let (mut world, p) = scene();
    world.queue(&p, ChangeKind::Limits);
    world.advance(SHORT_DELAY_SECONDS);
    let mut accounts = apply_accounts(&p);
    accounts.sender = p.relayer.pubkey();
    let ix = apply_limits_ix(accounts);
    assert_vault_error(world.send(&[ix], &[&p.relayer]), VaultError::NotSender);
}

#[test]
fn an_apply_takes_only_its_own_kind() {
    let (mut world, p) = scene();
    world.queue(&p, ChangeKind::Guardian);
    world.advance(LONG_DELAY_SECONDS);
    for kind in [ChangeKind::Limits, ChangeKind::WithdrawalWallet] {
        let ix = world.apply_instruction(&p, kind);
        assert_vault_error(
            world.send(&[ix], &[&p.relayer]),
            VaultError::WrongChangeKind,
        );
    }
}

#[test]
fn a_limits_change_has_to_change_something_within_bounds() {
    let (mut world, p) = scene();
    let same = LimitsChange {
        cap: Some(CAP),
        threshold: Some(THRESHOLD),
        resume: true,
        spender: Some(p.spender.pubkey()),
    };
    let refused = [
        (no_limits(), VaultError::NothingToChange),
        (same, VaultError::NothingToChange),
        (raise_cap(0), VaultError::CapOutOfBounds),
        (raise_cap(MAX_CAP + 1), VaultError::CapOutOfBounds),
        (raise_cap(THRESHOLD - 1), VaultError::ThresholdAboveCap),
        (
            LimitsChange {
                threshold: Some(CAP + 1),
                ..no_limits()
            },
            VaultError::ThresholdAboveCap,
        ),
    ];
    for (change, error) in refused {
        assert_vault_error(world.queue_limits(&p, change), error);
    }
}

#[test]
fn roles_stay_independent_when_queued() {
    let (mut world, p) = scene();
    let spender = |key| LimitsChange {
        spender: Some(key),
        ..no_limits()
    };
    assert_vault_error(
        world.queue_limits(&p, spender(p.guardian.pubkey())),
        VaultError::GuardianNotIndependent,
    );
    assert_vault_error(
        world.queue_limits(&p, spender(Pubkey::default())),
        VaultError::DefaultAddress,
    );
    for key in [p.f.sender.pubkey(), p.spender.pubkey()] {
        assert_vault_error(
            world.queue_guardian(&p, Some(key)),
            VaultError::GuardianNotIndependent,
        );
    }
    assert_vault_error(
        world.queue_guardian(&p, Some(p.guardian.pubkey())),
        VaultError::NothingToChange,
    );
    assert_vault_error(
        world.queue_guardian(&p, Some(Pubkey::default())),
        VaultError::DefaultAddress,
    );
    // The sender may also spend.
    world
        .queue_limits(&p, spender(p.f.sender.pubkey()))
        .unwrap();
}

#[test]
fn roles_are_checked_again_at_apply_time() {
    let (mut world, p) = scene();
    let key = new_key();
    let change = LimitsChange {
        spender: Some(key),
        ..no_limits()
    };
    world.queue_limits(&p, change).unwrap();
    world.edit_allowance(&p.f, |a| a.guardian = Some(key));
    world.advance(SHORT_DELAY_SECONDS);
    assert_vault_error(world.apply(&p), VaultError::GuardianNotIndependent);
    // It can still be cancelled.
    world.cancel_change(&p, &p.f.sender).unwrap();

    for role in [0, 1] {
        let key = new_key();
        world.queue_guardian(&p, Some(key)).unwrap();
        if role == 0 {
            world.edit_allowance(&p.f, |a| a.spender = Some(key));
        } else {
            world.edit_allowance(&p.f, |a| a.guardian = Some(key));
        }
        world.advance(LONG_DELAY_SECONDS);
        let expected = if role == 0 {
            VaultError::GuardianNotIndependent
        } else {
            VaultError::NothingToChange
        };
        assert_vault_error(world.apply(&p), expected);
        world.cancel_change(&p, &p.f.sender).unwrap();
    }
}

#[test]
fn a_limits_change_that_no_longer_fits_fails_to_apply() {
    let (mut world, p) = scene();
    let change = LimitsChange {
        threshold: Some(CAP),
        ..no_limits()
    };
    world.queue_limits(&p, change).unwrap();
    world.edit_allowance(&p.f, |a| a.cap = CAP - 1);
    world.advance(SHORT_DELAY_SECONDS);
    assert_vault_error(world.apply(&p), VaultError::ThresholdAboveCap);
}

#[test]
fn adding_a_guardian_waits_a_day_and_replacing_or_removing_a_week() {
    let (mut world, p) = scene();
    world.queue_guardian(&p, None).unwrap();
    let pending: PendingChange = world.read(change_address(p.f.allowance));
    assert_eq!(pending.applies_at, NOW + LONG_DELAY_SECONDS);
    world.advance(LONG_DELAY_SECONDS);
    world.apply(&p).unwrap();
    assert_eq!(world.allowance(&p.f).guardian, None);
    assert_vault_error(world.queue_guardian(&p, None), VaultError::NothingToChange);
    world.queue_guardian(&p, Some(new_key())).unwrap();
    let pending: PendingChange = world.read(change_address(p.f.allowance));
    assert_eq!(pending.applies_at, world.now() + SHORT_DELAY_SECONDS);
}

#[test]
fn an_addition_cannot_replace_a_guardian_who_appeared_meanwhile() {
    let (mut world, p) = scene();
    world.edit_allowance(&p.f, |a| a.guardian = None);
    world.queue_guardian(&p, Some(new_key())).unwrap();
    let guardian = p.guardian.pubkey();
    world.edit_allowance(&p.f, |a| a.guardian = Some(guardian));
    world.advance(SHORT_DELAY_SECONDS);
    assert_vault_error(world.apply(&p), VaultError::ChangeNotDue);
}

#[test]
fn a_bad_withdrawal_wallet_is_refused() {
    let (mut world, p) = scene();
    let own = [
        p.f.allowance,
        p.f.vault,
        p.f.reserve,
        change_address(p.f.allowance),
    ];
    for wallet in own {
        assert_vault_error(
            world.queue_wallet(&p, wallet),
            VaultError::WithdrawalWalletIsOwnAccount,
        );
    }
    assert_vault_error(
        world.queue_wallet(&p, Pubkey::default()),
        VaultError::DefaultAddress,
    );
    assert_vault_error(
        world.queue_wallet(&p, p.f.wallet),
        VaultError::NothingToChange,
    );
}

#[test]
fn route_rules_hold_when_queued() {
    let (mut world, p) = scene();
    let good = world.destination(p.f.mint);
    let other_mint = world.create_mint(TOKEN, 6);
    let wrong_mint = world.destination(other_mint);
    let owned = world.create_ata(p.f.allowance, p.f.mint);
    let attester = Some(new_key());
    let bank = RouteKind::AdBankWire;
    let refused = [
        (bank, wrong_mint, attester, VaultError::WrongMint),
        (bank, p.f.vault, attester, VaultError::DestinationIsVault),
        (
            bank,
            owned,
            attester,
            VaultError::DestinationOwnedByAllowance,
        ),
        (bank, good, None, VaultError::AttesterRequired),
        (
            bank,
            good,
            Some(Pubkey::default()),
            VaultError::DefaultAddress,
        ),
        (
            RouteKind::Wallet,
            good,
            attester,
            VaultError::AttesterNotAllowed,
        ),
    ];
    for (kind, destination, attester, error) in refused {
        assert_vault_error(world.queue_route(&p, kind, destination, attester), error);
    }
    world.edit_allowance(&p.f, |a| a.next_route = 16);
    assert_vault_error(
        world.queue_route(&p, bank, good, attester),
        VaultError::TooManyRoutes,
    );
}

#[test]
fn route_rules_hold_again_at_apply_time() {
    let (mut world, p) = scene();
    let destination = world.destination(p.f.mint);
    world
        .queue_route(&p, RouteKind::Wallet, destination, None)
        .unwrap();
    world.advance(SHORT_DELAY_SECONDS);

    let another = world.destination(p.f.mint);
    let mut accounts = apply_route_accounts(&world, &p);
    accounts.destination = another;
    let ix = apply_route_ix(accounts);
    assert_vault_error(
        world.send(&[ix], &[&p.relayer]),
        VaultError::WrongDestination,
    );

    let allowance = p.f.allowance;
    world.edit_token_account(destination, |t| t.owner = allowance);
    assert_vault_error(world.apply(&p), VaultError::DestinationOwnedByAllowance);
    world.edit_token_account(destination, |t| t.owner = allowance_vault::id());
    world.edit_allowance(&p.f, |a| a.next_route = 16);
    let accounts = apply_route_accounts(&world, &p);
    let ix = apply_route_ix(accounts);
    assert_vault_error(world.send(&[ix], &[&p.relayer]), VaultError::TooManyRoutes);
    world.cancel_change(&p, &p.f.sender).unwrap();
}

#[test]
fn a_stranger_applying_a_route_pays_only_the_fee() {
    let (mut world, p) = scene();
    let before = world.lamports(p.f.sender.pubkey());
    let destination = world.destination(p.f.mint);
    world
        .queue_route(&p, RouteKind::Wallet, destination, None)
        .unwrap();
    let held = change_rent(&world) + route_rent(&world);
    assert_eq!(world.lamports(change_address(p.f.allowance)), held);
    assert_eq!(world.lamports(p.f.sender.pubkey()), before - held);
    world.advance(SHORT_DELAY_SECONDS);
    let stranger = world.funded_keypair();
    let had = world.lamports(stranger.pubkey());
    let ix = world.apply_instruction(&p, ChangeKind::Route);
    let sent = world.send(&[ix], &[&stranger]).unwrap();
    assert_eq!(world.lamports(stranger.pubkey()), had - sent.meta.fee);
    assert_eq!(
        world.lamports(route_address(p.f.allowance, 3)),
        route_rent(&world)
    );
    // What is left is the change's own rent, back with the sender.
    assert_eq!(
        world.lamports(p.f.sender.pubkey()),
        before - route_rent(&world)
    );
}

#[test]
fn a_pre_funded_change_or_route_address_does_not_block() {
    for dust in [1, 50_000_000] {
        let (mut world, p) = scene();
        let change = change_address(p.f.allowance);
        let route = route_address(p.f.allowance, 3);
        world.set_lamports(change, dust);
        world.set_lamports(route, dust);
        let before = world.lamports(p.f.sender.pubkey());
        let destination = world.destination(p.f.mint);
        world
            .queue_route(&p, RouteKind::Wallet, destination, None)
            .unwrap();
        world.advance(SHORT_DELAY_SECONDS);
        world.apply(&p).unwrap();
        let made: Route = world.route(route);
        assert_eq!(made.destination, destination);
        let kept = route_rent(&world).max(dust);
        assert_eq!(world.lamports(route), kept);
        // Every lamport the route did not need ends with the sender, the dust included.
        let added = kept - dust.min(kept);
        assert_eq!(world.lamports(p.f.sender.pubkey()) + added, before + dust);
    }
    let (mut world, p) = scene();
    world.set_lamports(change_address(p.f.allowance), 1);
    world.queue(&p, ChangeKind::Limits);
}

#[test]
fn the_recorded_slot_is_checked_as_well_as_the_account() {
    let (mut world, p) = scene();
    world.edit_allowance(&p.f, |a| a.queued = Some(ChangeKind::Guardian));
    assert_vault_error(
        world.queue_limits(&p, raise_cap(CAP + 1)),
        VaultError::ChangeAlreadyQueued,
    );
}
