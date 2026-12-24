//! Every change against every state: claims, withdrawals and the rent of a queued change.

mod support;

use allowance_vault::{ChangeKind, VaultError, LONG_DELAY_SECONDS, SHORT_DELAY_SECONDS};
use solana_keypair::Keypair;
use solana_signer::Signer;
use support::*;

const LARGE: u64 = THRESHOLD + USDC;
const SMALL: u64 = 80 * USDC;

#[derive(Clone, Copy, Debug)]
enum Step {
    Tighten,
    Disable,
    Undo,
    Apply(ChangeKind),
    FinishResignation,
}

const STEPS: [Step; 8] = [
    Step::Tighten,
    Step::Disable,
    Step::Undo,
    Step::Apply(ChangeKind::Limits),
    Step::Apply(ChangeKind::Route),
    Step::Apply(ChangeKind::Guardian),
    Step::Apply(ChangeKind::WithdrawalWallet),
    Step::FinishResignation,
];

/// Does what has to happen before the claim, so the step itself comes after it.
fn prepare(world: &mut World, p: &Party, step: Step) {
    match step {
        Step::Tighten | Step::Disable => {}
        Step::Undo => drop(world.tighten(p, lower_cap(CAP - 10)).unwrap()),
        Step::Apply(kind) => {
            world.queue(p, kind);
            world.advance(delay_of(kind));
        }
        Step::FinishResignation => {
            world.resign(p).unwrap();
            world.advance(LONG_DELAY_SECONDS - 1);
        }
    }
}

fn run(world: &mut World, p: &mut Party, step: Step) {
    match step {
        Step::Tighten => drop(world.tighten(p, lower_cap(CAP - 20)).unwrap()),
        // The other partner route, so the claim's own route stays active.
        Step::Disable => drop(world.disable(p, OTHER_PARTNER).unwrap()),
        Step::Undo => drop(world.undo(p).unwrap()),
        Step::Apply(ChangeKind::Guardian) => {
            let pending: allowance_vault::PendingChange = world.read(change_address(p.f.allowance));
            world.apply(p).unwrap();
            assert!(matches!(
                pending.change,
                allowance_vault::Change::Guardian(Some(_))
            ));
        }
        Step::Apply(_) => drop(world.apply(p).unwrap()),
        Step::FinishResignation => {
            world.advance(1);
            drop(world.finish_resignation(p).unwrap());
        }
    }
}

/// A claim made before `step` is dead after it, and anyone can clear it.
fn claim_dies(route_amount: u64, step: Step) {
    let mut world = World::with_config();
    let mut p = world.party();
    // A guardian replacement the test can sign for.
    let next = Keypair::new();
    if let Step::Apply(ChangeKind::Guardian) = step {
        world.queue_guardian(&p, Some(next.pubkey())).unwrap();
        world.advance(LONG_DELAY_SECONDS);
    } else {
        prepare(&mut world, &p, step);
    }
    let n = world.requested(&p, PARTNER, route_amount);
    let version = world.claim(&p, n).rules_version;
    run(&mut world, &mut p, step);
    assert!(world.allowance(&p.f).rules_version > version, "{step:?}");

    if let Step::Apply(ChangeKind::Guardian) = step {
        p.guardian = next;
    }
    if route_amount > THRESHOLD {
        let expected = match step {
            Step::FinishResignation => VaultError::NotGuardian,
            _ => VaultError::RulesChanged,
        };
        assert_vault_error(world.approve(&p, n), expected);
    } else {
        assert_vault_error(world.capture(&p, n), VaultError::RulesChanged);
    }
    let stranger = world.funded_keypair();
    let ix = cancel_ix(cancel_accounts(&p, stranger.pubkey(), n));
    world.send_as(&p, ix, &stranger).unwrap();
}

#[test]
fn a_waiting_claim_dies_with_every_change() {
    for step in STEPS {
        claim_dies(LARGE, step);
    }
}

#[test]
fn an_approved_claim_dies_with_every_change() {
    for step in STEPS {
        claim_dies(SMALL, step);
    }
}

#[test]
fn a_guardian_cannot_kill_claims_by_resigning_and_taking_it_back() {
    let mut world = World::with_config();
    let p = world.party();
    let small = world.requested(&p, PARTNER, SMALL);
    world.resign(&p).unwrap();
    world.cancel_resignation(&p).unwrap();
    world.resign(&p).unwrap();
    world.capture(&p, small).unwrap();
    // Still the guardian until the leave date.
    let large = world.requested(&p, PARTNER, LARGE);
    world.cancel_resignation(&p).unwrap();
    world.approve(&p, large).unwrap();
}

#[test]
fn an_undo_does_not_revive_a_claim_the_tightening_killed() {
    for amount in [LARGE, SMALL] {
        let mut world = World::with_config();
        let p = world.party();
        let n = world.requested(&p, PARTNER, amount);
        world.tighten(&p, lower_cap(CAP - 10)).unwrap();
        world.undo(&p).unwrap();
        let result = if amount > THRESHOLD {
            world.approve(&p, n)
        } else {
            world.capture(&p, n)
        };
        assert_vault_error(result, VaultError::RulesChanged);
    }
}

#[test]
fn withdraw_works_in_every_state_with_every_change_queued() {
    for kind in KINDS {
        let (mut world, authority) = World::with_pause_authority();
        let p = world.party();
        world.tighten(&p, pause()).unwrap();
        world.queue(&p, kind);
        world.set_program_pause(&authority, 60).unwrap();
        world.withdraw(&p.f, USDC).unwrap();
        world.resign(&p).unwrap();
        world.withdraw(&p.f, USDC).unwrap();
        world.advance(LONG_DELAY_SECONDS);
        world.withdraw(&p.f, USDC).unwrap();
        world.finish_resignation(&p).unwrap();
        world.withdraw(&p.f, USDC).unwrap();
        world.disable(&p, PARTNER).unwrap();
        world.withdraw(&p.f, USDC).unwrap();
        assert_eq!(world.token_balance(p.f.vault), FUNDED - 5 * USDC);
    }
}

#[test]
fn withdraw_follows_the_wallet_only_once_the_change_applied() {
    let mut world = World::with_config();
    let p = world.party();
    let wallet = Keypair::new().pubkey();
    world.queue_wallet(&p, wallet).unwrap();
    world.advance(LONG_DELAY_SECONDS - 1);
    world.withdraw(&p.f, USDC).unwrap();
    assert_eq!(world.token_balance(ata(p.f.wallet, p.f.mint)), USDC);
    world.advance(1);
    world.apply(&p).unwrap();
    assert_vault_error(
        world.withdraw(&p.f, USDC),
        VaultError::WrongWithdrawalWallet,
    );
}

#[derive(Clone, Copy, Debug)]
enum Action {
    Tighten,
    Disable,
    Undo,
    Apply,
    Cancel,
}

#[test]
fn every_queued_change_against_every_action() {
    use Action::*;
    for kind in KINDS {
        for action in [Tighten, Disable, Undo, Apply, Cancel] {
            let mut world = World::with_config();
            let p = world.party();
            if matches!(action, Undo) {
                world.tighten(&p, lower_cap(CAP - 10)).unwrap();
            }
            let before = world.lamports(p.f.sender.pubkey());
            world.queue(&p, kind);
            let queued = world.lamports(p.f.sender.pubkey());
            assert!(queued < before);
            match action {
                Tighten => drop(world.tighten(&p, pause()).unwrap()),
                Disable => drop(world.disable(&p, PARTNER).unwrap()),
                Undo => drop(world.undo(&p).unwrap()),
                Apply => {
                    world.advance(delay_of(kind).max(SHORT_DELAY_SECONDS));
                    world.apply(&p).unwrap();
                }
                Cancel => drop(world.cancel_change(&p, &p.f.sender).unwrap()),
            }
            let after = world.lamports(p.f.sender.pubkey());
            let dropped = kind.is_dropped_by_tightening();
            let kept = matches!(action, Tighten | Disable | Undo) && !dropped;
            if kept {
                assert_eq!(world.allowance(&p.f).queued, Some(kind));
                assert_eq!(after, queued, "{kind:?} {action:?}");
            } else {
                assert!(world.nothing_queued(&p), "{kind:?} {action:?}");
                let route = matches!(action, Apply) && kind == ChangeKind::Route;
                let spent = if route { route_rent(&world) } else { 0 };
                assert_eq!(after, before - spent, "{kind:?} {action:?}");
            }
        }
    }
}

#[test]
fn a_change_account_that_is_not_droppable_is_left_alone_when_passed() {
    let mut world = World::with_config();
    let p = world.party();
    world.queue(&p, ChangeKind::Guardian);
    let accounts = tighten_accounts(&p);
    let ix = tighten_ix(accounts, pause());
    world.send_as(&p, ix, &p.f.sender).unwrap();
    assert_eq!(world.allowance(&p.f).queued, Some(ChangeKind::Guardian));
    assert!(world.lamports(change_address(p.f.allowance)) > 0);
}

#[test]
fn a_strangers_lamports_on_the_change_address_change_nothing() {
    let mut world = World::with_config();
    let p = world.party();
    let address = change_address(p.f.allowance);
    world.set_lamports(address, 2_000_000);
    world.tighten(&p, pause()).unwrap();
    assert!(world.allowance(&p.f).paused);
    assert_eq!(world.lamports(address), 2_000_000);
}

#[test]
fn only_the_current_spender_can_claim() {
    let mut world = World::with_config();
    let mut p = world.party();
    let revoke = allowance_vault::TightenArgs {
        revoke_spender: true,
        ..Default::default()
    };
    world.tighten(&p, revoke).unwrap();
    assert_vault_error(world.request(&p, PARTNER, SMALL), VaultError::NotClaimant);

    let next = Keypair::new();
    let change = allowance_vault::LimitsChange {
        spender: Some(next.pubkey()),
        ..no_limits()
    };
    world.queue_limits(&p, change).unwrap();
    world.advance(delay_of(ChangeKind::Limits));
    world.apply(&p).unwrap();
    assert_vault_error(world.request(&p, PARTNER, SMALL), VaultError::NotClaimant);
    p.spender = next;
    world.request(&p, PARTNER, SMALL).unwrap();
}
