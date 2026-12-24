mod support;

use allowance_vault::{RouteKind, VaultError};
use anchor_lang::{error::ErrorCode, prelude::Pubkey};
use solana_keypair::Keypair;
use solana_signer::Signer;
use support::*;

fn setup() -> (World, Fixture, Pubkey) {
    let mut world = World::new();
    let f = world.created();
    let destination = world.destination(f.mint);
    (world, f, destination)
}

#[test]
fn a_wallet_route_and_a_partner_route_are_stored() {
    let (mut world, f, destination) = setup();
    let attester = Keypair::new().pubkey();
    world
        .add_route(&f, 0, RouteKind::Wallet, destination, None)
        .unwrap();
    world
        .add_route(&f, 1, RouteKind::Rda, destination, Some(attester))
        .unwrap();

    let route = world.route(route_address(f.allowance, 1));
    assert_eq!(route.allowance, f.allowance);
    assert_eq!(route.number, 1);
    assert_eq!(route.kind, RouteKind::Rda);
    assert_eq!(route.destination, destination);
    assert_eq!(route.attester, Some(attester));
    assert!(route.active);
    assert_eq!(
        route.bump,
        Pubkey::find_program_address(&[b"route", f.allowance.as_ref(), &[1]], &program_id()).1
    );
    assert_eq!(world.allowance(&f).next_route, 2);
}

#[test]
fn a_stranger_cannot_add_a_route() {
    let (mut world, f, destination) = setup();
    let stranger = world.funded_keypair();
    let mut accounts = add_route_accounts(&f, 0, destination);
    accounts.sender = stranger.pubkey();
    let ix = add_route_ix(accounts, wallet_route());
    assert_vault_error(world.send(&[ix], &[&stranger]), VaultError::NotSender);
}

#[test]
fn a_stranger_cannot_pair_their_allowance_with_this_vault() {
    let (mut world, f, destination) = setup();
    let theirs = world.created();
    let mut accounts = add_route_accounts(&theirs, 0, destination);
    accounts.vault = f.vault;
    let ix = add_route_ix(accounts, wallet_route());
    assert_anchor_error(
        world.send(&[ix], &[&theirs.sender]),
        ErrorCode::ConstraintSeeds,
    );
}

fn wallet_route() -> allowance_vault::AddRouteArgs {
    allowance_vault::AddRouteArgs {
        kind: RouteKind::Wallet,
        attester: None,
    }
}

#[test]
fn no_route_after_funding_even_once_the_vault_is_empty_again() {
    let (mut world, f, destination) = setup();
    world.fund(&f, 90 * USDC).unwrap();
    assert_vault_error(
        world.add_route(&f, 0, RouteKind::Wallet, destination, None),
        VaultError::AllowanceAlreadyUsed,
    );
    world.withdraw(&f, 90 * USDC).unwrap();
    assert_vault_error(
        world.add_route(&f, 0, RouteKind::Wallet, destination, None),
        VaultError::AllowanceAlreadyUsed,
    );
}

#[test]
fn a_direct_transfer_is_not_funding() {
    let (mut world, f, destination) = setup();
    world.send_directly(&f, 3 * USDC);
    world
        .add_route(&f, 0, RouteKind::Wallet, destination, None)
        .unwrap();
}

#[test]
fn no_route_once_a_claim_exists() {
    let (mut world, f, destination) = setup();
    world.edit_allowance(&f, |a| a.next_claim = 1);
    assert_vault_error(
        world.add_route(&f, 0, RouteKind::Wallet, destination, None),
        VaultError::AllowanceAlreadyUsed,
    );
}

#[test]
fn a_destination_of_another_mint_is_refused() {
    let (mut world, f, _) = setup();
    let other_mint = world.create_mint(TOKEN, 6);
    let destination = world.destination(other_mint);
    assert_vault_error(
        world.add_route(&f, 0, RouteKind::Wallet, destination, None),
        VaultError::WrongMint,
    );
}

#[test]
fn a_token_2022_destination_is_refused() {
    let (mut world, f, _) = setup();
    let other_mint = world.create_mint(TOKEN_2022, 6);
    let destination = world.destination(other_mint);
    assert_anchor_error(
        world.add_route(&f, 0, RouteKind::Wallet, destination, None),
        ErrorCode::AccountOwnedByWrongProgram,
    );
}

#[test]
fn a_destination_that_is_not_a_token_account_is_refused() {
    let (mut world, f, _) = setup();
    let wallet = world.funded_keypair().pubkey();
    assert_anchor_error(
        world.add_route(&f, 0, RouteKind::Wallet, wallet, None),
        ErrorCode::AccountOwnedByWrongProgram,
    );
}

#[test]
fn the_vault_cannot_be_a_destination() {
    let (mut world, f, _) = setup();
    assert_vault_error(
        world.add_route(&f, 0, RouteKind::Wallet, f.vault, None),
        VaultError::DestinationIsVault,
    );
}

#[test]
fn a_token_account_of_our_own_addresses_cannot_be_a_destination() {
    let (mut world, f, _) = setup();
    for own in [f.allowance, f.vault, f.reserve] {
        let trapped = world.create_ata(own, f.mint);
        assert_vault_error(
            world.add_route(&f, 0, RouteKind::Wallet, trapped, None),
            VaultError::DestinationOwnedByAllowance,
        );
    }
}

#[test]
fn every_partner_kind_needs_an_attester() {
    let (mut world, f, destination) = setup();
    for kind in [RouteKind::AdBankWire, RouteKind::Rda, RouteKind::Mtss] {
        assert_vault_error(
            world.add_route(&f, 0, kind, destination, None),
            VaultError::AttesterRequired,
        );
    }
}

#[test]
fn a_wallet_route_cannot_have_an_attester() {
    let (mut world, f, destination) = setup();
    let attester = Some(Keypair::new().pubkey());
    assert_vault_error(
        world.add_route(&f, 0, RouteKind::Wallet, destination, attester),
        VaultError::AttesterNotAllowed,
    );
}

#[test]
fn the_default_address_cannot_attest() {
    let (mut world, f, destination) = setup();
    assert_vault_error(
        world.add_route(&f, 0, RouteKind::Mtss, destination, Some(Pubkey::default())),
        VaultError::DefaultAddress,
    );
}

#[test]
fn the_seventeenth_route_is_refused() {
    let (mut world, f, destination) = setup();
    for number in 0..16 {
        world
            .add_route(&f, number, RouteKind::Wallet, destination, None)
            .unwrap();
    }
    assert_vault_error(
        world.add_route(&f, 16, RouteKind::Wallet, destination, None),
        VaultError::TooManyRoutes,
    );
}

#[test]
fn lamports_already_on_the_route_address_do_not_block_creation() {
    for lamports in [1, 50_000_000] {
        let (mut world, f, destination) = setup();
        let route = route_address(f.allowance, 0);
        world.set_lamports(route, lamports);
        world
            .add_route(&f, 0, RouteKind::Wallet, destination, None)
            .unwrap();
        assert_eq!(world.route(route).destination, destination);
    }
}
