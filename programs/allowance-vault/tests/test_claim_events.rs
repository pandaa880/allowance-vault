mod support;

use allowance_vault::{
    events::{
        ClaimApproved, ClaimCancelled, ClaimClosed, ClaimExpired, ClaimRefunded, ClaimRejected,
        ClaimReleased, ClaimRequested, PayoutConfirmed, PayoutFailed,
    },
    ClaimState, CLAIM_LIFETIME_SECONDS as LIFE, CLOSE_DELAY_SECONDS,
};
use anchor_lang::{AnchorDeserialize, Discriminator};
use solana_signer::Signer;
use support::*;

const AMOUNT: u64 = 90 * USDC;

fn scene() -> (World, Party) {
    let mut world = World::with_config();
    let p = world.party();
    (world, p)
}

/// How many events of type `T` the self-calls carry.
fn count<T: AnchorDeserialize + Discriminator>(sent: &Sent) -> usize {
    sent.meta.inner_instructions[0]
        .iter()
        .filter(|inner| {
            inner
                .instruction
                .data
                .strip_prefix(anchor_lang::event::EVENT_IX_TAG_LE)
                .is_some_and(|body| body.starts_with(T::DISCRIMINATOR))
        })
        .count()
}

#[test]
fn a_partner_request_up_to_the_threshold_emits_requested_and_approved() {
    let (mut world, p) = scene();
    let sent = world.request(&p, PARTNER, AMOUNT).unwrap();
    let e: ClaimRequested = event(&sent);
    assert_eq!(e.allowance, p.f.allowance);
    assert_eq!(e.claim, claim_address(p.f.allowance, 0));
    assert_eq!(e.number, 0);
    assert_eq!(e.route, route_address(p.f.allowance, PARTNER));
    assert_eq!(e.amount, AMOUNT);
    assert_eq!(e.biller_hash, BILLER);
    assert_eq!(e.period_index, 0);
    assert_eq!(e.rules_version, 1);
    assert_eq!(e.time, NOW);
    let e: ClaimApproved = event(&sent);
    assert_eq!(e.claim, claim_address(p.f.allowance, 0));
    assert_eq!(e.amount, AMOUNT);
    assert_eq!(e.expires_at, NOW + LIFE);
    assert_eq!(count::<ClaimReleased>(&sent), 0);
}

#[test]
fn a_wallet_request_up_to_the_threshold_emits_requested_and_released() {
    let (mut world, p) = scene();
    let sent = world.request(&p, WALLET, AMOUNT).unwrap();
    let e: ClaimReleased = event(&sent);
    assert_eq!(e.claim, claim_address(p.f.allowance, 0));
    assert_eq!(e.destination, world.destination_of(&p, WALLET));
    assert_eq!(e.amount, AMOUNT);
    assert_eq!(e.tracked_funds, FUNDED - AMOUNT);
    assert_eq!(count::<ClaimRequested>(&sent), 1);
    assert_eq!(count::<ClaimApproved>(&sent), 0);
}

#[test]
fn approval_and_capture_emit_their_events() {
    let (mut world, p) = scene();
    let n = world.requested(&p, PARTNER, THRESHOLD + 1);
    world.advance(LIFE - 1);
    let sent = world.approve(&p, n).unwrap();
    let e: ClaimApproved = event(&sent);
    assert_eq!(e.expires_at, world.now() + LIFE);
    assert_eq!(e.number, n);
    assert_eq!(e.amount, THRESHOLD + 1);
    let sent = world.capture(&p, n).unwrap();
    let e: ClaimReleased = event(&sent);
    assert_eq!(e.amount, THRESHOLD + 1);

    let n = world.requested(&p, WALLET, THRESHOLD + 2);
    let sent = world.approve(&p, n).unwrap();
    let e: ClaimReleased = event(&sent);
    assert_eq!(e.amount, THRESHOLD + 2);
    assert_eq!(count::<ClaimApproved>(&sent), 0);
}

#[test]
fn every_way_a_claim_ends_emits_its_event() {
    let (mut world, p) = scene();
    let n = world.requested(&p, PARTNER, THRESHOLD + 1);
    let e: ClaimRejected = event(&world.reject(&p, n).unwrap());
    assert_eq!((e.number, e.amount), (n, THRESHOLD + 1));
    let e: ClaimClosed = event(&world.close(&p, n).unwrap());
    assert_eq!((e.number, e.lamports), (n, claim_rent(&world)));
    assert_eq!(e.state, ClaimState::Rejected);

    let n = world.requested(&p, PARTNER, AMOUNT);
    let e: ClaimCancelled = event(&world.cancel(&p, n).unwrap());
    assert_eq!((e.number, e.amount), (n, AMOUNT));
    assert_eq!(e.canceller, p.f.sender.pubkey());

    let n = world.requested(&p, PARTNER, AMOUNT);
    world.advance(LIFE);
    let e: ClaimExpired = event(&world.expire(&p, n).unwrap());
    assert_eq!((e.number, e.amount), (n, AMOUNT));
}

#[test]
fn the_partners_answers_emit_their_events() {
    let (mut world, p) = scene();
    let n = world.requested(&p, PARTNER, AMOUNT);
    world.capture(&p, n).unwrap();
    let e: PayoutConfirmed = event(&world.confirm(&p, n).unwrap());
    assert_eq!((e.number, e.receipt_hash), (n, RECEIPT));
    let e: ClaimRefunded = event(&world.refund(&p, n).unwrap());
    assert_eq!((e.number, e.amount, e.tracked_funds), (n, AMOUNT, FUNDED));

    let n = world.requested(&p, PARTNER, AMOUNT);
    world.capture(&p, n).unwrap();
    let e: PayoutFailed = event(&world.fail(&p, n).unwrap());
    assert_eq!((e.number, e.reason), (n, 3));
}

#[test]
fn the_closing_event_says_how_the_claim_ended() {
    let (mut world, p) = scene();
    for state in [
        ClaimState::Cancelled,
        ClaimState::Expired,
        ClaimState::PartnerConfirmed,
        ClaimState::Refunded,
    ] {
        let n = world.claim_in(&p, PARTNER, state);
        world.advance(CLOSE_DELAY_SECONDS);
        let e: ClaimClosed = event(&world.close(&p, n).unwrap());
        assert_eq!((e.number, e.state), (n, state));
    }
    let n = world.claim_in(&p, WALLET, ClaimState::Released);
    let e: ClaimClosed = event(&world.close(&p, n).unwrap());
    assert_eq!((e.number, e.state), (n, ClaimState::Released));
}
