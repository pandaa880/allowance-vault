//! Single attack sequences left over from the reviews of the claim and rule-change work.

mod support;

use allowance_vault::{
    accounts, ChangeKind, ClaimState, RouteKind, VaultError, SHORT_DELAY_SECONDS,
};
use anchor_lang::{
    error::ErrorCode, prelude::Pubkey, solana_program::instruction::Instruction,
    solana_program::system_program,
};
use solana_signer::Signer;
use support::*;

/// Above the threshold, so the guardian has to approve.
const LARGE: u64 = THRESHOLD + USDC;

fn scene() -> (World, Party) {
    let mut world = World::with_config();
    let p = world.party();
    (world, p)
}

fn bytes(world: &World, address: Pubkey) -> Vec<u8> {
    world.svm.get_account(&address).unwrap().data
}

#[test]
fn undo_refuses_another_allowances_change_and_touches_neither() {
    let (mut world, p) = scene();
    let other = world.party();
    world.tighten(&p, lower_cap(CAP - USDC)).unwrap();
    for party in [&p, &other] {
        world.queue(party, ChangeKind::Limits);
    }
    let watched = [
        p.f.allowance,
        other.f.allowance,
        change_address(p.f.allowance),
        change_address(other.f.allowance),
    ];
    let before = watched.map(|address| bytes(&world, address));

    let mut accounts = undo_accounts(&p, p.guardian.pubkey());
    accounts.pending_change = change_address(other.f.allowance);
    assert_anchor_error(
        world.send_as(&p, undo_ix(accounts), &p.guardian),
        ErrorCode::ConstraintSeeds,
    );
    assert_eq!(watched.map(|address| bytes(&world, address)), before);
}

#[test]
fn undo_and_disable_work_right_after_a_change_is_cancelled() {
    let (mut world, p) = scene();
    world.tighten(&p, lower_cap(CAP - USDC)).unwrap();
    world.queue(&p, ChangeKind::Limits);
    world.cancel_change(&p, &p.f.sender).unwrap();
    world.undo(&p).unwrap();
    assert_eq!(world.allowance(&p.f).cap, CAP);

    world.queue(&p, ChangeKind::Route);
    world.cancel_change(&p, &p.f.sender).unwrap();
    world.disable(&p, WALLET).unwrap();
}

#[test]
fn undo_and_disable_work_right_after_a_change_is_applied() {
    let (mut world, p) = scene();
    world.tighten(&p, lower_cap(CAP - 10 * USDC)).unwrap();
    world.queue(&p, ChangeKind::Limits);
    world.advance(SHORT_DELAY_SECONDS);
    world.apply(&p).unwrap();
    // The applied change ended the undo, so it is refused for that reason and not for the now
    // empty change account.
    assert_vault_error(world.undo(&p), VaultError::NothingToUndo);
    world.tighten(&p, lower_cap(CAP - 20 * USDC)).unwrap();
    world.undo(&p).unwrap();

    world.queue(&p, ChangeKind::Route);
    world.advance(SHORT_DELAY_SECONDS);
    world.apply(&p).unwrap();
    world.disable(&p, WALLET).unwrap();
}

#[test]
fn an_undo_that_drops_a_route_returns_all_its_rent_to_the_sender() {
    let (mut world, p) = scene();
    world.tighten(&p, lower_cap(CAP - USDC)).unwrap();
    world.queue(&p, ChangeKind::Route);
    let change = world.lamports(change_address(p.f.allowance));
    assert_eq!(change, change_rent(&world) + route_rent(&world));
    let sender = world.lamports(p.f.sender.pubkey());

    world.undo(&p).unwrap();

    assert_eq!(world.lamports(p.f.sender.pubkey()), sender + change);
    assert_eq!(world.lamports(p.guardian.pubkey()), 0);
    assert!(world.nothing_queued(&p));
}

/// `apply_route` on whatever is queued, which the support builder cannot make.
fn apply_route_anyway(world: &World, p: &Party) -> Instruction {
    apply_route_ix(accounts::ApplyRoute {
        allowance: p.f.allowance,
        sender: p.f.sender.pubkey(),
        pending_change: change_address(p.f.allowance),
        destination: world.destination_of(p, WALLET),
        route: route_address(p.f.allowance, world.allowance(&p.f).next_route),
        system_program: system_program::ID,
        event_authority: event_authority(),
        program: program_id(),
    })
}

#[test]
fn apply_route_refuses_every_other_kind() {
    for kind in KINDS.into_iter().filter(|kind| *kind != ChangeKind::Route) {
        let (mut world, p) = scene();
        world.queue(&p, kind);
        world.advance(delay_of(kind));
        let ix = apply_route_anyway(&world, &p);
        assert_vault_error(
            world.send(&[ix], &[&p.relayer]),
            VaultError::WrongChangeKind,
        );
    }
}

#[test]
fn every_other_apply_refuses_a_queued_route() {
    let (mut world, p) = scene();
    world.queue(&p, ChangeKind::Route);
    world.advance(delay_of(ChangeKind::Guardian));
    for kind in KINDS.into_iter().filter(|kind| *kind != ChangeKind::Route) {
        let ix = world.apply_instruction(&p, kind);
        assert_vault_error(
            world.send(&[ix], &[&p.relayer]),
            VaultError::WrongChangeKind,
        );
    }
    world.apply(&p).unwrap();
}

#[test]
fn capture_works_again_exactly_at_the_end_of_the_pause() {
    let (mut world, authority) = World::with_pause_authority();
    let p = world.party();
    let n = world.claim_in(&p, PARTNER, ClaimState::Approved);
    world.set_program_pause(&authority, 100).unwrap();
    world.advance(99);
    assert_vault_error(world.capture(&p, n), VaultError::ProgramPaused);
    world.advance(1);
    world.capture(&p, n).unwrap();
}

#[test]
fn a_queued_route_whose_destination_closed_cannot_apply_but_can_be_cancelled() {
    let (mut world, p) = scene();
    let destination = world.destination(p.f.mint);
    world
        .queue_route(&p, RouteKind::Wallet, destination, None)
        .unwrap();
    world.advance(SHORT_DELAY_SECONDS);
    world.close_token_account(destination);
    assert_anchor_error(world.apply(&p), ErrorCode::AccountNotInitialized);

    let change = world.lamports(change_address(p.f.allowance));
    let sender = world.lamports(p.f.sender.pubkey());
    world.cancel_change(&p, &p.f.sender).unwrap();
    assert_eq!(world.lamports(p.f.sender.pubkey()), sender + change);
    assert!(world.nothing_queued(&p));
}

#[test]
fn close_refuses_another_allowances_claim() {
    let (mut world, p) = scene();
    let other = world.party();
    let n = world.claim_in(&other, PARTNER, ClaimState::Cancelled);
    let mut accounts = close_accounts(&world, &other, n);
    accounts.allowance = p.f.allowance;
    accounts.rent_reserve = p.f.reserve;
    let ix = close_ix(accounts);
    assert_vault_error(world.send(&[ix], &[&p.relayer]), VaultError::WrongAllowance);
    assert_eq!(world.state(&other, n), ClaimState::Cancelled);
}

#[test]
fn a_refund_after_a_full_withdrawal_can_be_withdrawn_too() {
    let (mut world, p) = scene();
    let n = world.claim_in(&p, PARTNER, ClaimState::Released);
    let amount = world.claim(&p, n).amount;
    world.withdraw(&p.f, FUNDED - amount).unwrap();
    assert_eq!(world.allowance(&p.f).tracked_funds, 0);

    world.refund(&p, n).unwrap();

    assert_eq!(world.allowance(&p.f).tracked_funds, amount);
    world.withdraw(&p.f, amount).unwrap();
    assert_eq!(world.token_balance(p.f.vault), 0);
}

#[test]
fn approval_after_a_withdrawal_that_still_covers_the_claim_pays_it() {
    let (mut world, p) = scene();
    let n = world.requested(&p, WALLET, LARGE);
    world.withdraw(&p.f, FUNDED - LARGE).unwrap();
    world.approve(&p, n).unwrap();
    assert_eq!(world.balance_of_route(&p, WALLET), LARGE);
    assert_eq!(world.token_balance(p.f.vault), 0);
}

#[test]
fn approval_after_a_withdrawal_that_left_too_little_is_refused() {
    let (mut world, p) = scene();
    let n = world.requested(&p, WALLET, LARGE);
    world.withdraw(&p.f, FUNDED - LARGE + 1).unwrap();
    assert_vault_error(world.approve(&p, n), VaultError::RulesChanged);
    assert_eq!(world.balance_of_route(&p, WALLET), 0);
}

#[test]
fn a_pre_funded_claim_address_and_a_dusted_reserve_still_make_a_claim() {
    let (mut world, p) = scene();
    let (held, dust) = (1_000, 5);
    let claim = claim_address(p.f.allowance, 0);
    world.set_lamports(claim, held);
    // Just more than the claim still needs, and too little to stay behind.
    let reserve = claim_rent(&world) - held + dust;
    world.set_lamports(p.f.reserve, reserve);

    let n = world.requested(&p, PARTNER, USDC);

    assert_eq!(world.lamports(p.f.reserve), 0);
    assert_eq!(world.lamports(claim), held + reserve);
    world.cancel(&p, n).unwrap();
    world.close(&p, n).unwrap();
    assert_eq!(world.lamports(p.f.reserve), held + reserve);
    world.withdraw_rent(&p.f, None).unwrap();
}
