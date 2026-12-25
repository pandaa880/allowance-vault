mod support;

use allowance_vault::{ClaimState, VaultError, CLAIM_LIFETIME_SECONDS as LIFE};
use anchor_lang::error::ErrorCode;
use solana_keypair::Keypair;
use solana_signer::Signer;
use support::*;

const AMOUNT: u64 = 90 * USDC;

/// An approved partner claim, ready to capture.
fn approved() -> (World, Party, u64) {
    let mut world = World::with_config();
    let p = world.party();
    let n = world.requested(&p, PARTNER, AMOUNT);
    (world, p, n)
}

fn released() -> (World, Party, u64) {
    let (mut world, p, n) = approved();
    world.capture(&p, n).unwrap();
    (world, p, n)
}

#[test]
fn capture_takes_exactly_the_amount_to_the_routes_destination() {
    let (mut world, p, n) = approved();
    for amount in [AMOUNT - 1, AMOUNT + 1, 0] {
        assert_vault_error(
            world.capture_amount(&p, n, amount),
            VaultError::ClaimAmountMismatch,
        );
    }
    world.capture(&p, n).unwrap();
    assert_eq!(world.state(&p, n), ClaimState::Released);
    assert_eq!(world.claim(&p, n).released_at, Some(NOW));
    assert_eq!(world.balance_of_route(&p, PARTNER), AMOUNT);
    assert_eq!(world.token_balance(p.f.vault), FUNDED - AMOUNT);
    let allowance = world.allowance(&p.f);
    assert_eq!(allowance.tracked_funds, FUNDED - AMOUNT);
    assert_eq!(allowance.pending_claim, None);
    assert_eq!(allowance.period_used, AMOUNT);
}

#[test]
fn a_claim_is_captured_once() {
    let (mut world, p, n) = released();
    assert_vault_error(world.capture(&p, n), VaultError::WrongClaimState);
    assert_eq!(world.balance_of_route(&p, PARTNER), AMOUNT);
}

#[test]
fn capture_before_approval_is_refused() {
    let mut world = World::with_config();
    let p = world.party();
    let n = world.requested(&p, PARTNER, THRESHOLD + 1);
    assert_vault_error(world.capture(&p, n), VaultError::WrongClaimState);
}

#[test]
fn capture_at_expiry_is_refused() {
    let (mut world, p, n) = approved();
    world.advance(LIFE);
    assert_vault_error(world.capture(&p, n), VaultError::ClaimExpired);
}

#[test]
fn capture_is_refused_under_a_pause_a_rules_change_or_a_disabled_route() {
    let (mut world, p, n) = approved();
    world.edit_allowance(&p.f, |a| a.paused = true);
    assert_vault_error(world.capture(&p, n), VaultError::AllowancePaused);
    world.edit_allowance(&p.f, |a| a.paused = false);
    world.edit_config(|c| c.paused_until = NOW + 5);
    assert_vault_error(world.capture(&p, n), VaultError::ProgramPaused);
    world.edit_config(|c| c.paused_until = 0);
    world.edit_route(&p, PARTNER, |r| r.active = false);
    assert_vault_error(world.capture(&p, n), VaultError::RouteInactive);
    world.edit_route(&p, PARTNER, |r| r.active = true);
    world.edit_allowance(&p.f, |a| a.rules_version = 2);
    assert_vault_error(world.capture(&p, n), VaultError::RulesChanged);
}

#[test]
fn a_withdrawal_below_the_claim_kills_it_even_after_new_funding() {
    let mut world = World::with_config();
    let p = world.party_funded(500 * USDC);
    let n = world.requested(&p, PARTNER, AMOUNT);
    world.withdraw(&p.f, 500 * USDC - AMOUNT + 1).unwrap();
    world.fund(&p.f, 300 * USDC).unwrap();
    assert_vault_error(world.capture(&p, n), VaultError::RulesChanged);
}

#[test]
fn direct_transfers_are_withdrawn_first_and_leave_a_pending_claim_payable() {
    let mut world = World::with_config();
    let p = world.party_funded(500 * USDC);
    world.send_directly(&p.f, 100 * USDC);
    // 180 is above the threshold, so the guardian approves it.
    let n = world.requested(&p, PARTNER, 180 * USDC);
    world.approve(&p, n).unwrap();
    world.withdraw(&p.f, 420 * USDC).unwrap();
    assert_eq!(world.allowance(&p.f).rules_version, 1);
    assert_eq!(world.allowance(&p.f).tracked_funds, 180 * USDC);
    world.capture(&p, n).unwrap();
    assert_eq!(world.token_balance(p.f.vault), 0);
}

#[test]
fn one_unit_more_than_that_kills_the_claim() {
    let mut world = World::with_config();
    let p = world.party_funded(500 * USDC);
    world.send_directly(&p.f, 100 * USDC);
    let n = world.requested(&p, PARTNER, 180 * USDC);
    world.approve(&p, n).unwrap();
    world.withdraw(&p.f, 420 * USDC + 1).unwrap();
    assert!(world.allowance(&p.f).rules_version > 1);
    assert_vault_error(world.capture(&p, n), VaultError::RulesChanged);
}

#[test]
fn only_the_routes_own_attester_acts_on_a_claim() {
    let (mut world, p, n) = approved();
    let other = world.party();
    let stranger = Keypair::new();
    let wrong = [&stranger, &p.other_attester, &other.attester, &p.f.sender];
    for who in wrong {
        let mut accounts = capture_accounts(&world, &p, n);
        accounts.attester = who.pubkey();
        let ix = capture_ix(accounts, AMOUNT);
        assert_vault_error(world.send_as(&p, ix, who), VaultError::NotAttester);
    }
    world.capture(&p, n).unwrap();
    for who in wrong {
        let mut accounts = confirm_accounts(&world, &p, n);
        accounts.attester = who.pubkey();
        let ix = confirm_ix(accounts, RECEIPT);
        assert_vault_error(world.send_as(&p, ix, who), VaultError::NotAttester);
        let mut accounts = fail_accounts(&world, &p, n);
        accounts.attester = who.pubkey();
        let ix = fail_ix(accounts, 1);
        assert_vault_error(world.send_as(&p, ix, who), VaultError::NotAttester);
        let mut accounts = refund_accounts(&world, &p, n);
        accounts.attester = who.pubkey();
        let ix = refund_ix(accounts);
        // The tokens are the real attester's, so this signer cannot even name them.
        assert_vault_error(
            world.send_as(&p, ix, who),
            VaultError::RefundSourceNotAttesters,
        );
    }
    assert_eq!(world.state(&p, n), ClaimState::Released);
}

#[test]
fn a_refund_needs_the_attesters_signature_over_its_own_tokens() {
    let (mut world, p, n) = released();
    let other_source = ata(p.other_attester.pubkey(), p.f.mint);
    world.mint_to(p.f.mint, other_source, AMOUNT);
    let mut accounts = refund_accounts(&world, &p, n);
    accounts.source = other_source;
    let ix = refund_ix(accounts);
    assert_vault_error(
        world.send_as(&p, ix.clone(), &p.attester),
        VaultError::RefundSourceNotAttesters,
    );
    // Permission to spend someone else's tokens is not enough either.
    world.edit_token_account(other_source, |a| {
        a.delegate = Some(p.attester.pubkey()).into();
        a.delegated_amount = AMOUNT;
    });
    assert_vault_error(
        world.send_as(&p, ix, &p.attester),
        VaultError::RefundSourceNotAttesters,
    );
    // A stranger with its own tokens is not the route's attester.
    let (stranger, source) = world.funder(&p.f, AMOUNT);
    let mut accounts = refund_accounts(&world, &p, n);
    accounts.attester = stranger.pubkey();
    accounts.source = source;
    let ix = refund_ix(accounts);
    assert_vault_error(world.send_as(&p, ix, &stranger), VaultError::NotAttester);
}

#[test]
fn confirm_stores_the_receipt() {
    let (mut world, p, n) = released();
    world.confirm(&p, n).unwrap();
    let claim = world.claim(&p, n);
    assert_eq!(claim.state, ClaimState::PartnerConfirmed);
    assert_eq!(claim.receipt_hash, Some(RECEIPT));
    assert_vault_error(world.fail(&p, n), VaultError::WrongClaimState);
    assert_vault_error(world.confirm(&p, n), VaultError::WrongClaimState);
}

#[test]
fn a_failed_payout_gives_no_cap_back_until_it_is_refunded_once() {
    let (mut world, p, n) = released();
    world.fail(&p, n).unwrap();
    assert_eq!(world.state(&p, n), ClaimState::PayoutFailed);
    assert_eq!(world.allowance(&p.f).period_used, AMOUNT);
    assert_vault_error(world.confirm(&p, n), VaultError::WrongClaimState);
    world.refund(&p, n).unwrap();
    assert_eq!(world.state(&p, n), ClaimState::Refunded);
    let allowance = world.allowance(&p.f);
    assert_eq!(allowance.period_used, 0);
    assert_eq!(allowance.tracked_funds, FUNDED);
    assert_eq!(world.token_balance(p.f.vault), FUNDED);
    assert_eq!(world.balance_of_route(&p, PARTNER), 0);
    world.mint_to(p.f.mint, ata(p.attester.pubkey(), p.f.mint), AMOUNT);
    assert_vault_error(world.refund(&p, n), VaultError::WrongClaimState);
}

#[test]
fn confirm_fail_and_refund_work_whatever_changed_since() {
    for finish in [ClaimState::PartnerConfirmed, ClaimState::PayoutFailed] {
        let (mut world, p, n) = released();
        world.edit_route(&p, PARTNER, |r| r.active = false);
        world.edit_allowance(&p.f, |a| {
            a.paused = true;
            a.rules_version = 9;
        });
        world.edit_config(|c| c.paused_until = NOW + DAY);
        world.advance(2 * LIFE);
        if finish == ClaimState::PayoutFailed {
            world.fail(&p, n).unwrap();
        } else {
            world.confirm(&p, n).unwrap();
        }
        assert_eq!(world.state(&p, n), finish);
        world.refund(&p, n).unwrap();
        assert_eq!(world.state(&p, n), ClaimState::Refunded);
    }
}

#[test]
fn capture_confirm_fail_and_refund_refuse_a_wallet_route() {
    let mut world = World::with_config();
    let p = world.party();
    let n = world.requested(&p, WALLET, 60 * USDC);
    let refused = VaultError::NotPartnerRoute;
    assert_vault_error(world.capture(&p, n), refused);
    assert_vault_error(world.confirm(&p, n), refused);
    assert_vault_error(world.fail(&p, n), refused);
    world.mint_to(p.f.mint, ata(p.attester.pubkey(), p.f.mint), 60 * USDC);
    assert_vault_error(world.refund(&p, n), VaultError::NotPartnerRoute);
}

#[test]
fn a_late_refund_raises_tracked_funds_and_leaves_the_new_periods_usage() {
    let (mut world, p, first) = released();
    world.advance(31 * DAY);
    let second = world.requested(&p, WALLET, 25 * USDC);
    assert_eq!(world.claim(&p, second).period_index, 1);
    world.refund(&p, first).unwrap();
    let allowance = world.allowance(&p.f);
    assert_eq!(allowance.period_used, 25 * USDC);
    assert_eq!(allowance.tracked_funds, FUNDED - 25 * USDC);
}

#[test]
fn a_refund_before_any_request_of_the_new_period_leaves_usage_alone() {
    let (mut world, p, n) = released();
    world.advance(31 * DAY);
    world.refund(&p, n).unwrap();
    assert_eq!(world.allowance(&p.f).period_used, AMOUNT);
    assert_eq!(world.allowance(&p.f).tracked_funds, FUNDED);
}

#[test]
fn a_swapped_account_is_refused_on_capture_and_refund() {
    use allowance_vault::accounts::{CaptureClaim, RefundClaim};
    let (mut world, p, n) = approved();
    let other = world.party();
    world.requested(&other, PARTNER, AMOUNT);
    let mint = world.create_mint(TOKEN, 6);
    let second_route = route_address(p.f.allowance, OTHER_PARTNER);
    let second_destination = world.destination_of(&p, OTHER_PARTNER);

    let foreign = capture_accounts(&world, &other, 0);
    let swaps: [Swap<CaptureClaim>; 10] = [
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
            "another route",
            vault(VaultError::WrongRoute),
            Box::new(move |a| a.route = second_route),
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
            "own other destination",
            vault(VaultError::WrongDestination),
            Box::new(move |a| a.destination = second_destination),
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
        let mut accounts = capture_accounts(&world, &p, n);
        swap(&mut accounts);
        let ix = capture_ix(accounts, AMOUNT);
        assert_eq!(
            world.send_as(&p, ix, &p.attester).err(),
            refusal(code),
            "{what}"
        );
    }
    assert_eq!(world.token_balance(p.f.vault), FUNDED);

    world.capture(&p, n).unwrap();
    world.capture(&other, 0).unwrap();
    let foreign = refund_accounts(&world, &other, 0);
    let swaps: [Swap<RefundClaim>; 8] = [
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
            "vault as source",
            vault(VaultError::RefundSourceNotAttesters),
            Box::new(move |a| a.source = foreign.vault),
        ),
        (
            "source",
            vault(VaultError::RefundSourceNotAttesters),
            Box::new(move |a| a.source = foreign.source),
        ),
        (
            "mint",
            vault(VaultError::WrongMint),
            Box::new(move |a| a.mint = mint),
        ),
        (
            "token program",
            anchor(ErrorCode::InvalidProgramId),
            Box::new(|a| a.token_program = TOKEN_2022),
        ),
    ];
    for (what, code, swap) in swaps {
        let mut accounts = refund_accounts(&world, &p, n);
        swap(&mut accounts);
        let ix = refund_ix(accounts);
        assert_eq!(
            world.send_as(&p, ix, &p.attester).err(),
            refusal(code),
            "{what}"
        );
    }
    assert_eq!(world.state(&p, n), ClaimState::Released);
}

#[test]
fn a_swapped_account_is_refused_on_request_confirm_and_close() {
    use allowance_vault::accounts::RequestClaim;
    let mut world = World::with_config();
    let p = world.party();
    let other = world.party();
    let mint = world.create_mint(TOKEN, 6);
    let foreign = request_accounts(&world, &other, other.spender.pubkey(), WALLET, 0);
    let swaps: [Swap<RequestClaim>; 10] = [
        (
            "allowance",
            anchor(ErrorCode::ConstraintSeeds),
            Box::new(move |a| a.allowance = foreign.allowance),
        ),
        (
            "route",
            anchor(ErrorCode::ConstraintSeeds),
            Box::new(move |a| a.route = foreign.route),
        ),
        (
            "claim",
            anchor(ErrorCode::ConstraintSeeds),
            Box::new(move |a| a.claim = foreign.claim),
        ),
        (
            "reserve",
            anchor(ErrorCode::ConstraintSeeds),
            Box::new(move |a| a.rent_reserve = foreign.rent_reserve),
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
        (
            "system program",
            anchor(ErrorCode::InvalidProgramId),
            Box::new(|a| a.system_program = TOKEN),
        ),
    ];
    for (what, code, swap) in swaps {
        let mut accounts = request_accounts(&world, &p, p.spender.pubkey(), WALLET, 0);
        swap(&mut accounts);
        let ix = request_ix(accounts, 0, AMOUNT, BILLER);
        assert_eq!(
            world.send_as(&p, ix, &p.spender).err(),
            refusal(code),
            "{what}"
        );
    }
    assert_eq!(world.token_balance(p.f.vault), FUNDED);

    let n = world.claim_in(&p, PARTNER, ClaimState::Released);
    let foreign_route = route_address(other.f.allowance, PARTNER);
    let second_route = route_address(p.f.allowance, OTHER_PARTNER);
    for route in [foreign_route, second_route] {
        let mut accounts = confirm_accounts(&world, &p, n);
        accounts.route = route;
        let ix = confirm_ix(accounts, RECEIPT);
        assert_vault_error(world.send_as(&p, ix, &p.attester), VaultError::WrongRoute);
        let mut accounts = fail_accounts(&world, &p, n);
        accounts.route = route;
        let ix = fail_ix(accounts, 1);
        assert_vault_error(world.send_as(&p, ix, &p.attester), VaultError::WrongRoute);
    }
    world.confirm(&p, n).unwrap();
    world.advance(allowance_vault::CLOSE_DELAY_SECONDS);
    let foreign_accounts = close_accounts(&world, &p, n);
    let swapped = [
        v_allowance(&world, &p, n, other.f.allowance),
        v_reserve(&world, &p, n, other.f.reserve),
        v_route(&world, &p, n, route_address(p.f.allowance, WALLET)),
    ];
    for (accounts, code) in swapped {
        let result = world.send(&[close_ix(accounts)], &[&p.relayer]);
        assert_eq!(result.err(), refusal(code));
    }
    world
        .send(&[close_ix(foreign_accounts)], &[&p.relayer])
        .unwrap();
}

#[test]
fn a_swapped_allowance_or_claim_is_refused_on_reject_cancel_and_expire() {
    let mut world = World::with_config();
    let p = world.party();
    let other = world.party();
    let n = world.requested(&p, PARTNER, THRESHOLD + 1);
    world.requested(&other, PARTNER, THRESHOLD + 1);
    world.advance(LIFE);
    let wrong = [
        (other.f.allowance, claim_address(p.f.allowance, n)),
        (p.f.allowance, claim_address(other.f.allowance, 0)),
    ];
    for (allowance, claim) in wrong {
        let mut accounts = reject_accounts(&p, n);
        (accounts.allowance, accounts.claim) = (allowance, claim);
        assert_vault_error(
            world.send_as(&p, reject_ix(accounts), &p.guardian),
            VaultError::WrongAllowance,
        );
        let mut accounts = cancel_accounts(&p, p.f.sender.pubkey(), n);
        (accounts.allowance, accounts.claim) = (allowance, claim);
        assert_vault_error(
            world.send_as(&p, cancel_ix(accounts), &p.f.sender),
            VaultError::WrongAllowance,
        );
        let mut accounts = expire_accounts(&p, n);
        (accounts.allowance, accounts.claim) = (allowance, claim);
        let result = world.send(&[expire_ix(accounts)], &[&p.relayer]);
        assert_vault_error(result, VaultError::WrongAllowance);
    }
    assert_eq!(world.state(&p, n), ClaimState::Requested);
}

type Swapped = (allowance_vault::accounts::CloseClaim, u32);

fn v_allowance(
    world: &World,
    p: &Party,
    n: u64,
    allowance: anchor_lang::prelude::Pubkey,
) -> Swapped {
    let mut accounts = close_accounts(world, p, n);
    accounts.allowance = allowance;
    (accounts, vault(VaultError::WrongAllowance))
}

fn v_reserve(world: &World, p: &Party, n: u64, reserve: anchor_lang::prelude::Pubkey) -> Swapped {
    let mut accounts = close_accounts(world, p, n);
    accounts.rent_reserve = reserve;
    (accounts, anchor(ErrorCode::ConstraintSeeds))
}

fn v_route(world: &World, p: &Party, n: u64, route: anchor_lang::prelude::Pubkey) -> Swapped {
    let mut accounts = close_accounts(world, p, n);
    accounts.route = route;
    (accounts, vault(VaultError::WrongRoute))
}

#[test]
fn another_attester_cannot_refund_with_its_own_tokens() {
    let (mut world, p, n) = released();
    let other = world.party();
    for who in [&p.other_attester, &other.attester] {
        let source = ata(who.pubkey(), p.f.mint);
        world.mint_to(p.f.mint, source, AMOUNT);
        let mut accounts = refund_accounts(&world, &p, n);
        accounts.attester = who.pubkey();
        accounts.source = source;
        let ix = refund_ix(accounts);
        assert_vault_error(world.send_as(&p, ix, who), VaultError::NotAttester);
    }
}

#[test]
fn another_allowances_claim_is_refused_on_confirm_and_fail() {
    let (mut world, p, n) = released();
    let other = world.party();
    let theirs = world.requested(&other, PARTNER, AMOUNT);
    world.capture(&other, theirs).unwrap();
    let foreign = claim_address(other.f.allowance, theirs);
    // With its own allowance beside it the route still gives the claim away.
    for (allowance, error) in [
        (p.f.allowance, VaultError::WrongAllowance),
        (other.f.allowance, VaultError::WrongRoute),
    ] {
        let mut accounts = confirm_accounts(&world, &p, n);
        (accounts.claim, accounts.allowance) = (foreign, allowance);
        let ix = confirm_ix(accounts, RECEIPT);
        assert_vault_error(world.send_as(&p, ix, &p.attester), error);
        let mut accounts = fail_accounts(&world, &p, n);
        (accounts.claim, accounts.allowance) = (foreign, allowance);
        let ix = fail_ix(accounts, 1);
        assert_vault_error(world.send_as(&p, ix, &p.attester), error);
    }
}

#[test]
fn a_receipt_has_to_name_the_claims_own_allowance() {
    let (mut world, p, n) = released();
    let other = world.party();
    let mut accounts = confirm_accounts(&world, &p, n);
    accounts.allowance = other.f.allowance;
    let ix = confirm_ix(accounts, RECEIPT);
    let sent = world.send_as(&p, ix, &p.attester);
    assert_vault_error(sent, VaultError::WrongAllowance);
    let mut accounts = fail_accounts(&world, &p, n);
    accounts.allowance = other.f.allowance;
    let ix = fail_ix(accounts, 1);
    let sent = world.send_as(&p, ix, &p.attester);
    assert_vault_error(sent, VaultError::WrongAllowance);
}
