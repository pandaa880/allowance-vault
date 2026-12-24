mod support;

use allowance_vault::{ClaimState, VaultError, CLAIM_LIFETIME_SECONDS as LIFE};
use anchor_lang::error::ErrorCode;
use solana_keypair::Keypair;
use solana_signer::Signer;
use support::*;

const LARGE: u64 = 300 * USDC;

/// A claim above the threshold, waiting for the guardian.
fn waiting(route: u8) -> (World, Party, u64) {
    let mut world = World::with_config();
    let p = world.party();
    let n = world.requested(&p, route, LARGE);
    (world, p, n)
}

#[test]
fn approval_of_a_partner_claim_starts_a_new_lifetime() {
    let (mut world, p, n) = waiting(PARTNER);
    world.advance(LIFE - 1);
    world.approve(&p, n).unwrap();
    let claim = world.claim(&p, n);
    assert_eq!(claim.state, ClaimState::Approved);
    assert_eq!(claim.expires_at, NOW + LIFE - 1 + LIFE);
    assert_eq!(world.token_balance(p.f.vault), FUNDED);
    world.advance(LIFE - 1);
    world.capture(&p, n).unwrap();
}

#[test]
fn approval_of_a_wallet_claim_releases_it() {
    let (mut world, p, n) = waiting(WALLET);
    world.approve(&p, n).unwrap();
    assert_eq!(world.state(&p, n), ClaimState::Released);
    assert_eq!(world.balance_of_route(&p, WALLET), LARGE);
    let allowance = world.allowance(&p.f);
    assert_eq!(allowance.tracked_funds, FUNDED - LARGE);
    assert_eq!(allowance.pending_claim, None);
}

#[test]
fn approval_at_expiry_is_refused() {
    let (mut world, p, n) = waiting(PARTNER);
    world.advance(LIFE);
    assert_vault_error(world.approve(&p, n), VaultError::ClaimExpired);
}

#[test]
fn the_guardian_signs_the_terms_it_was_shown() {
    let (mut world, p, n) = waiting(PARTNER);
    let claim = world.claim(&p, n);
    let elsewhere = route_address(p.f.allowance, OTHER_PARTNER);
    let shown = [
        (claim.amount + 1, claim.route, claim.biller_hash),
        (claim.amount - 1, claim.route, claim.biller_hash),
        (claim.amount, elsewhere, claim.biller_hash),
        (claim.amount, claim.route, [8; 32]),
    ];
    for (amount, route, biller_hash) in shown {
        let accounts = approve_accounts(&world, &p, n);
        let ix = approve_ix(accounts, amount, route, biller_hash);
        assert_vault_error(
            world.send_as(&p, ix, &p.guardian),
            VaultError::ClaimTermsMismatch,
        );
    }
}

#[test]
fn only_the_recorded_guardian_approves_or_rejects() {
    let (mut world, p, n) = waiting(PARTNER);
    let other = world.party();
    let stranger = Keypair::new();
    let claim = world.claim(&p, n);
    for who in [&stranger, &other.guardian, &p.spender, &p.f.sender] {
        let mut accounts = approve_accounts(&world, &p, n);
        accounts.guardian = who.pubkey();
        let ix = approve_ix(accounts, claim.amount, claim.route, claim.biller_hash);
        assert_vault_error(world.send_as(&p, ix, who), VaultError::NotGuardian);
        let mut accounts = reject_accounts(&p, n);
        accounts.guardian = who.pubkey();
        let ix = reject_ix(accounts);
        assert_vault_error(world.send_as(&p, ix, who), VaultError::NotGuardian);
    }
}

#[test]
fn approval_is_refused_under_a_pause_a_rules_change_or_a_disabled_route() {
    let (mut world, p, n) = waiting(PARTNER);
    world.edit_allowance(&p.f, |a| a.paused = true);
    assert_vault_error(world.approve(&p, n), VaultError::AllowancePaused);
    world.edit_allowance(&p.f, |a| a.paused = false);
    world.edit_config(|c| c.paused_until = NOW + 5);
    assert_vault_error(world.approve(&p, n), VaultError::ProgramPaused);
    world.edit_config(|c| c.paused_until = 0);
    world.edit_route(&p, PARTNER, |r| r.active = false);
    assert_vault_error(world.approve(&p, n), VaultError::RouteInactive);
    world.edit_route(&p, PARTNER, |r| r.active = true);
    world.edit_allowance(&p.f, |a| a.rules_version = 3);
    assert_vault_error(world.approve(&p, n), VaultError::RulesChanged);
}

#[test]
fn rejection_gives_the_cap_back_and_works_under_both_pauses() {
    let (mut world, p, n) = waiting(PARTNER);
    world.edit_allowance(&p.f, |a| a.paused = true);
    world.edit_config(|c| c.paused_until = NOW + 5);
    world.reject(&p, n).unwrap();
    assert_eq!(world.state(&p, n), ClaimState::Rejected);
    let allowance = world.allowance(&p.f);
    assert_eq!(allowance.period_used, 0);
    assert_eq!(allowance.pending_claim, None);
    assert_eq!(allowance.tracked_funds, FUNDED);
}

#[test]
fn the_sender_and_the_spender_cancel_and_nobody_else_does() {
    let (mut world, p, n) = waiting(PARTNER);
    let other = world.party();
    let stranger = Keypair::new();
    for who in [&stranger, &p.guardian, &other.spender, &other.f.sender] {
        let ix = cancel_ix(cancel_accounts(&p, who.pubkey(), n));
        assert_vault_error(world.send_as(&p, ix, who), VaultError::NotClaimant);
    }
    let ix = cancel_ix(cancel_accounts(&p, p.spender.pubkey(), n));
    world.send_as(&p, ix, &p.spender).unwrap();
    assert_eq!(world.state(&p, n), ClaimState::Cancelled);
    assert_eq!(world.allowance(&p.f).period_used, 0);
    assert_eq!(world.allowance(&p.f).pending_claim, None);
}

#[test]
fn anyone_cancels_a_claim_made_under_older_rules() {
    let (mut world, p, n) = waiting(PARTNER);
    // A withdrawal can raise the version more than once, so any difference counts.
    world.edit_allowance(&p.f, |a| a.rules_version = 4);
    let stranger = world.funded_keypair();
    let ix = cancel_ix(cancel_accounts(&p, stranger.pubkey(), n));
    world.send(&[ix], &[&stranger]).unwrap();
    assert_eq!(world.state(&p, n), ClaimState::Cancelled);
}

#[test]
fn an_approved_claim_can_be_cancelled_and_frees_the_slot() {
    let mut world = World::with_config();
    let p = world.party();
    let n = world.requested(&p, PARTNER, 90 * USDC);
    world.cancel(&p, n).unwrap();
    assert_vault_error(world.capture(&p, n), VaultError::WrongClaimState);
    world.request(&p, PARTNER, USDC).unwrap();
}

#[test]
fn anyone_expires_a_claim_from_its_expiry_on() {
    let (mut world, p, n) = waiting(PARTNER);
    world.advance(LIFE - 1);
    assert_vault_error(world.expire(&p, n), VaultError::ClaimNotExpired);
    world.advance(1);
    world.expire(&p, n).unwrap();
    assert_eq!(world.state(&p, n), ClaimState::Expired);
    assert_eq!(world.allowance(&p.f).period_used, 0);
    assert_eq!(world.allowance(&p.f).pending_claim, None);
}

#[test]
fn a_later_period_keeps_its_usage_when_an_old_claim_ends() {
    type End = fn(&mut World, &Party, u64) -> Sending;
    let ends: [End; 3] = [World::reject, World::cancel, World::expire];
    for end in ends {
        let (mut world, p, n) = waiting(PARTNER);
        world.advance(31 * DAY);
        // No request has rolled the stored period yet.
        end(&mut world, &p, n).unwrap();
        assert_eq!(world.allowance(&p.f).period_used, LARGE);
        world.request(&p, WALLET, 20 * USDC).unwrap();
        assert_eq!(world.allowance(&p.f).period_used, 20 * USDC);
    }
}

#[test]
fn a_swapped_account_is_refused_on_approve() {
    let (mut world, p, n) = waiting(WALLET);
    let other = world.party();
    world.requested(&other, WALLET, LARGE);
    let claim = world.claim(&p, n);
    let foreign = approve_accounts(&world, &other, 0);
    let mint = world.create_mint(TOKEN, 6);
    let swaps: [Swap<allowance_vault::accounts::ApproveClaim>; 8] = [
        (
            "allowance",
            vault(VaultError::WrongAllowance),
            Box::new(move |a| a.allowance = foreign.allowance),
        ),
        (
            "route",
            vault(VaultError::WrongRoute),
            Box::new(move |a| a.route = foreign.route),
        ),
        (
            "claim",
            vault(VaultError::WrongRoute),
            Box::new(move |a| a.claim = foreign.claim),
        ),
        (
            "vault",
            anchor(ErrorCode::ConstraintSeeds),
            Box::new(move |a| a.vault = foreign.vault),
        ),
        (
            "destination",
            vault(VaultError::WrongDestination),
            Box::new(move |a| a.destination = foreign.destination),
        ),
        (
            "mint",
            vault(VaultError::WrongMint),
            Box::new(move |a| a.mint = mint),
        ),
        (
            "config",
            anchor(ErrorCode::AccountDiscriminatorMismatch),
            Box::new(move |a| a.config = foreign.allowance),
        ),
        (
            "token program",
            anchor(ErrorCode::InvalidProgramId),
            Box::new(|a| a.token_program = TOKEN_2022),
        ),
    ];
    for (what, code, swap) in swaps {
        let mut accounts = approve_accounts(&world, &p, n);
        swap(&mut accounts);
        let ix = approve_ix(accounts, claim.amount, claim.route, claim.biller_hash);
        assert_eq!(
            world.send_as(&p, ix, &p.guardian).err(),
            refusal(code),
            "{what}"
        );
    }
    assert_eq!(world.token_balance(p.f.vault), FUNDED);
}
