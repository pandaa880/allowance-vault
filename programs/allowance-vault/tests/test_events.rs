mod support;

use allowance_vault::{
    events::{AllowanceCreated, Funded, RentWithdrawn, RouteAdded, Withdrawn},
    PendingClaim, RouteKind,
};
use solana_keypair::Keypair;
use solana_signer::Signer;
use support::*;

#[test]
fn create_emits_its_event() {
    let mut world = World::new();
    let f = world.plan();
    let sent = world.create(&f).unwrap();
    let e: AllowanceCreated = event(&sent);
    assert_eq!(e.allowance, f.allowance);
    assert_eq!(e.sender, f.sender.pubkey());
    assert_eq!(e.id, 41);
    assert_eq!(e.mint, f.mint);
    assert_eq!(e.spender, f.args.spender);
    assert_eq!(e.guardian, f.args.guardian);
    assert_eq!(e.withdrawal_wallet, f.wallet);
    assert_eq!(e.cap, CAP);
    assert_eq!(e.threshold, THRESHOLD);
    assert_eq!(e.period_anchor, NOW - 100);
    assert_eq!(e.period_length, 30 * DAY);
    assert_eq!(e.rent_lamports, RESERVE);
    assert_eq!(e.time, NOW);
}

#[test]
fn add_initial_route_emits_its_event() {
    let mut world = World::new();
    let f = world.created();
    let destination = world.destination(f.mint);
    let attester = Keypair::new().pubkey();
    let sent = world
        .add_route(&f, 0, RouteKind::AdBankWire, destination, Some(attester))
        .unwrap();
    let e: RouteAdded = event(&sent);
    assert_eq!(e.allowance, f.allowance);
    assert_eq!(e.route, route_address(f.allowance, 0));
    assert_eq!(e.number, 0);
    assert_eq!(e.kind, RouteKind::AdBankWire);
    assert_eq!(e.destination, destination);
    assert_eq!(e.attester, Some(attester));
    assert_eq!(e.time, NOW);
}

#[test]
fn fund_emits_its_event() {
    let mut world = World::new();
    let f = world.created();
    world.fund(&f, 40 * USDC).unwrap();
    let (funder, source) = world.funder(&f, 70 * USDC);
    let ix = fund_ix(fund_accounts(&f, funder.pubkey(), source), 65 * USDC);
    let sent = world.send(&[ix], &[&funder]).unwrap();
    let e: Funded = event(&sent);
    assert_eq!(e.allowance, f.allowance);
    assert_eq!(e.funder, funder.pubkey());
    assert_eq!(e.amount, 65 * USDC);
    assert_eq!(e.tracked_funds, 105 * USDC);
    assert_eq!(e.time, NOW);
}

#[test]
fn withdraw_emits_its_event() {
    let mut world = World::new();
    let f = world.created();
    world.fund(&f, 90 * USDC).unwrap();
    world.edit_allowance(&f, |a| {
        a.pending_claim = Some(PendingClaim {
            number: 0,
            amount: 80 * USDC,
        })
    });
    let sent = world.withdraw(&f, 35 * USDC).unwrap();
    let e: Withdrawn = event(&sent);
    assert_eq!(e.allowance, f.allowance);
    assert_eq!(e.destination, ata(f.wallet, f.mint));
    assert_eq!(e.amount, 35 * USDC);
    assert_eq!(e.tracked_funds, 55 * USDC);
    assert_eq!(e.rules_version, 2);
    assert_eq!(e.time, NOW);
}

#[test]
fn withdraw_rent_emits_its_event() {
    let mut world = World::new();
    let f = world.created();
    let sent = world.withdraw_rent(&f, 2_500_000).unwrap();
    let e: RentWithdrawn = event(&sent);
    assert_eq!(e.allowance, f.allowance);
    assert_eq!(e.amount, 2_500_000);
    assert_eq!(e.remaining, RESERVE - 2_500_000);
    assert_eq!(e.time, NOW);
}
