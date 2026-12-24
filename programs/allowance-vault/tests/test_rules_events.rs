//! Every rule change is an event read from the self-call.

mod support;

use allowance_vault::{
    events::*, ChangeKind, LimitsChange, RouteKind, LONG_DELAY_SECONDS as LONG,
    PROGRAM_PAUSE_GAP_SECONDS as GAP, SHORT_DELAY_SECONDS as SHORT,
};
use solana_keypair::Keypair;
use solana_signer::Signer;
use support::*;

fn scene() -> (World, Party) {
    let mut world = World::with_config();
    let p = world.party();
    (world, p)
}

#[test]
fn tightening_disabling_and_undoing() {
    let (mut world, p) = scene();
    world.queue_limits(&p, raise_cap(CAP + 1)).unwrap();
    let e: RulesTightened = event(&world.tighten(&p, lower_cap(CAP - 1)).unwrap());
    assert_eq!(e.allowance, p.f.allowance);
    assert_eq!((e.cap, e.threshold, e.paused), (CAP - 1, THRESHOLD, false));
    assert_eq!(e.spender, Some(p.spender.pubkey()));
    assert_eq!(e.dropped, Some(ChangeKind::Limits));
    assert_eq!((e.rules_version, e.time), (2, NOW));

    let e: RouteDisabled = event(&world.disable(&p, WALLET).unwrap());
    assert_eq!(e.route, route_address(p.f.allowance, WALLET));
    assert_eq!((e.number, e.dropped, e.rules_version), (WALLET, None, 3));

    let e: TighteningUndone = event(&world.undo(&p).unwrap());
    assert_eq!((e.cap, e.threshold, e.paused), (CAP, THRESHOLD, false));
    assert_eq!((e.dropped, e.rules_version), (None, 4));
}

#[test]
fn queued_events_carry_every_new_value_and_the_due_time() {
    let (mut world, p) = scene();
    let spender = Keypair::new().pubkey();
    let change = LimitsChange {
        cap: Some(CAP + 1),
        threshold: Some(THRESHOLD + 2),
        resume: true,
        spender: Some(spender),
    };
    let e: LimitsQueued = event(&world.queue_limits(&p, change).unwrap());
    assert_eq!((e.cap, e.threshold), (change.cap, change.threshold));
    assert_eq!((e.resume, e.spender), (true, Some(spender)));
    assert_eq!((e.applies_at, e.time), (NOW + SHORT, NOW));
    world.cancel_change(&p, &p.f.sender).unwrap();

    let destination = world.destination(p.f.mint);
    let attester = Some(Keypair::new().pubkey());
    let sent = world.queue_route(&p, RouteKind::Rda, destination, attester);
    let e: RouteQueued = event(&sent.unwrap());
    assert_eq!((e.kind, e.destination), (RouteKind::Rda, destination));
    assert_eq!((e.attester, e.applies_at), (attester, NOW + SHORT));
    world.cancel_change(&p, &p.f.sender).unwrap();

    let guardian = Some(Keypair::new().pubkey());
    let e: GuardianQueued = event(&world.queue_guardian(&p, guardian).unwrap());
    assert_eq!((e.guardian, e.applies_at), (guardian, NOW + LONG));
    let e: ChangeCancelled = event(&world.cancel_change(&p, &p.f.sender).unwrap());
    assert_eq!(e.kind, ChangeKind::Guardian);
    assert_eq!(e.canceller, p.f.sender.pubkey());

    let wallet = Keypair::new().pubkey();
    let e: WithdrawalWalletQueued = event(&world.queue_wallet(&p, wallet).unwrap());
    assert_eq!((e.withdrawal_wallet, e.applies_at), (wallet, NOW + LONG));
}

#[test]
fn applied_events_carry_the_result_and_the_version() {
    let (mut world, p) = scene();
    world.queue_limits(&p, raise_cap(CAP + 1)).unwrap();
    world.advance(SHORT);
    let e: LimitsApplied = event(&world.apply(&p).unwrap());
    assert_eq!((e.cap, e.threshold, e.paused), (CAP + 1, THRESHOLD, false));
    assert_eq!(e.rules_version, 2);

    let destination = world.destination(p.f.mint);
    world
        .queue_route(&p, RouteKind::Wallet, destination, None)
        .unwrap();
    world.advance(SHORT);
    let e: RouteApplied = event(&world.apply(&p).unwrap());
    assert_eq!(e.route, route_address(p.f.allowance, 3));
    assert_eq!((e.number, e.kind), (3, RouteKind::Wallet));
    assert_eq!((e.destination, e.attester), (destination, None));
    assert_eq!(e.rules_version, 3);

    world.queue_guardian(&p, None).unwrap();
    world.advance(LONG);
    let e: GuardianApplied = event(&world.apply(&p).unwrap());
    assert_eq!((e.guardian, e.rules_version), (None, 4));

    let wallet = Keypair::new().pubkey();
    world.queue_wallet(&p, wallet).unwrap();
    world.advance(LONG);
    let e: WithdrawalWalletApplied = event(&world.apply(&p).unwrap());
    assert_eq!((e.withdrawal_wallet, e.rules_version), (wallet, 5));
}

#[test]
fn resignation_events() {
    let (mut world, p) = scene();
    let guardian = p.guardian.pubkey();
    let e: GuardianResigning = event(&world.resign(&p).unwrap());
    assert_eq!((e.guardian, e.leave_at), (guardian, NOW + LONG));
    assert_eq!(e.rules_version, 2);
    let e: ResignationCancelled = event(&world.cancel_resignation(&p).unwrap());
    assert_eq!((e.guardian, e.rules_version), (guardian, 3));
    world.resign(&p).unwrap();
    world.advance(LONG);
    let e: GuardianLeft = event(&world.finish_resignation(&p).unwrap());
    assert_eq!((e.guardian, e.rules_version), (guardian, 5));
    assert_eq!(e.allowance, p.f.allowance);
}

#[test]
fn pause_events() {
    let (mut world, authority) = World::with_pause_authority();
    let e: ProgramPauseSet = event(&world.set_program_pause(&authority, 100).unwrap());
    assert_eq!(e.config, config_address());
    assert_eq!(
        (e.paused_until, e.cooldown_end),
        (NOW + 100, NOW + 100 + GAP)
    );
    world.advance(3);
    let e: ProgramPauseLifted = event(&world.lift_program_pause(&authority).unwrap());
    assert_eq!((e.paused_until, e.cooldown_end), (NOW + 3, NOW + 3 + GAP));
}
