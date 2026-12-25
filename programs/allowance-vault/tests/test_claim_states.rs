//! Every (state, instruction) pair: the allowed ones work, the rest fail on the state.

mod support;

use allowance_vault::{ClaimState, VaultError, CLOSE_DELAY_SECONDS};
use support::*;

use ClaimState::*;

const STATES: [ClaimState; 9] = [
    Requested,
    Approved,
    Released,
    Rejected,
    Cancelled,
    Expired,
    PartnerConfirmed,
    PayoutFailed,
    Refunded,
];

type Act = fn(&mut World, &Party, u64) -> Sending;

/// Runs `act` on a claim in every state. `ready` moves the clock so only the state can refuse.
fn check(act: Act, allowed: &[ClaimState], ready: i64) {
    for state in STATES {
        let mut world = World::with_config();
        let p = world.party();
        let n = world.claim_in(&p, PARTNER, state);
        world.advance(ready);
        let result = act(&mut world, &p, n);
        if allowed.contains(&state) {
            assert!(result.is_ok(), "{state:?}: {:?}", result.err());
        } else {
            let expected = refusal(vault(VaultError::WrongClaimState));
            assert_eq!(result.err(), expected, "{state:?}");
        }
    }
}

#[test]
fn approve_takes_only_a_requested_claim() {
    check(World::approve, &[Requested], 0);
}

#[test]
fn reject_takes_only_a_requested_claim() {
    check(World::reject, &[Requested], 0);
}

#[test]
fn cancel_takes_only_an_unreleased_claim() {
    check(World::cancel, &[Requested, Approved], 0);
}

#[test]
fn expire_takes_only_an_unreleased_claim() {
    check(
        World::expire,
        &[Requested, Approved],
        allowance_vault::CLAIM_LIFETIME_SECONDS,
    );
}

#[test]
fn capture_takes_only_an_approved_claim() {
    check(World::capture, &[Approved], 0);
}

#[test]
fn confirm_takes_only_a_released_claim() {
    check(World::confirm, &[Released], 0);
}

#[test]
fn fail_takes_only_a_released_claim() {
    check(World::fail, &[Released], 0);
}

#[test]
fn refund_takes_only_a_claim_whose_usdc_left() {
    check(
        |world, p, n| {
            // Enough for the refund even where nothing was captured.
            world.mint_to(
                p.f.mint,
                ata(solana_signer::Signer::pubkey(&p.attester), p.f.mint),
                CAP,
            );
            world.refund(p, n)
        },
        &[Released, PartnerConfirmed, PayoutFailed],
        0,
    );
}

#[test]
fn close_takes_only_a_finished_claim() {
    check(
        World::close,
        &[Rejected, Cancelled, Expired, PartnerConfirmed, Refunded],
        CLOSE_DELAY_SECONDS,
    );
}

#[test]
fn a_released_wallet_claim_can_only_be_closed() {
    let mut world = World::with_config();
    let p = world.party();
    let n = world.claim_in(&p, WALLET, Released);
    let state = VaultError::WrongClaimState;
    assert_vault_error(world.approve(&p, n), state);
    assert_vault_error(world.reject(&p, n), state);
    assert_vault_error(world.cancel(&p, n), state);
    assert_vault_error(world.expire(&p, n), state);
    world.close(&p, n).unwrap();
}
