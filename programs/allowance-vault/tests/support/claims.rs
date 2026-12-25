//! A world with a `Config`, and allowances whose every role has a key, plus builders for the claim
//! instructions.

use anchor_lang::{
    prelude::{Clock, Pubkey},
    solana_program::{bpf_loader_upgradeable, instruction::Instruction, system_program},
    AccountSerialize, InstructionData, Space, ToAccountMetas,
};
use solana_keypair::Keypair;
use solana_signer::Signer;

use allowance_vault::{accounts, instruction, Claim, ClaimState, Config, Route, RouteKind};

use super::*;

/// Route numbers of every [`Party`].
pub const PARTNER: u8 = 0;
pub const WALLET: u8 = 1;
/// A second partner route with its own attester.
pub const OTHER_PARTNER: u8 = 2;

pub const FUNDED: u64 = 2_000 * USDC;
pub const BILLER: [u8; 32] = [7; 32];
pub const RECEIPT: [u8; 32] = [9; 32];

/// One allowance with routes, funds and a key for every role.
pub struct Party {
    pub f: Fixture,
    pub spender: Keypair,
    pub guardian: Keypair,
    pub attester: Keypair,
    pub other_attester: Keypair,
    /// Pays every fee, so the signing roles need no SOL.
    pub relayer: Keypair,
}

pub fn config_address() -> Pubkey {
    pda(&[b"config"])
}

pub fn program_data_address() -> Pubkey {
    Pubkey::find_program_address(&[program_id().as_ref()], &bpf_loader_upgradeable::ID).0
}

pub fn claim_address(allowance: Pubkey, number: u64) -> Pubkey {
    pda(&[b"claim", allowance.as_ref(), &number.to_le_bytes()])
}

pub fn claim_rent(world: &World) -> u64 {
    world
        .svm
        .minimum_balance_for_rent_exemption(8 + Claim::INIT_SPACE)
}

impl World {
    pub fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
    }

    pub fn advance(&mut self, seconds: i64) {
        self.set_time(self.now() + seconds);
    }

    /// LiteSVM loads programs without an upgrade authority, so the tests write one in.
    pub fn set_upgrade_authority(&mut self, authority: Pubkey) {
        let address = program_data_address();
        let mut account = self.svm.get_account(&address).unwrap();
        // `UpgradeableLoaderState::ProgramData`: tag, slot, `Some(authority)`.
        account.data[..4].copy_from_slice(&3u32.to_le_bytes());
        account.data[12] = 1;
        account.data[13..45].copy_from_slice(authority.as_ref());
        self.svm.set_account(address, account).unwrap();
    }

    pub fn create_config(&mut self, authority: &Keypair, pause_authority: Pubkey) -> Sending {
        let ix = create_config_ix(create_config_accounts(authority.pubkey()), pause_authority);
        self.send(&[ix], &[authority])
    }

    /// A world where the program is set up for claims.
    pub fn with_config() -> Self {
        let mut world = Self::new();
        let authority = world.funded_keypair();
        world.set_upgrade_authority(authority.pubkey());
        world
            .create_config(&authority, Keypair::new().pubkey())
            .unwrap();
        world
    }

    /// An allowance with the three routes, funded with `amount`.
    pub fn party_funded(&mut self, amount: u64) -> Party {
        let spender = Keypair::new();
        let guardian = Keypair::new();
        let attester = Keypair::new();
        let other_attester = Keypair::new();
        let relayer = self.funded_keypair();
        let mut f = self.plan();
        f.args.spender = Some(spender.pubkey());
        f.args.guardian = Some(guardian.pubkey());
        f.args.rent_lamports = 50_000_000;
        self.create(&f).unwrap();
        // The partner's settlement account is its own, so refunds can come from it.
        let partner = self.create_ata(attester.pubkey(), f.mint);
        let wallet = self.destination(f.mint);
        let other = self.create_ata(other_attester.pubkey(), f.mint);
        let attesters = [Some(attester.pubkey()), Some(other_attester.pubkey())];
        self.add_route(&f, PARTNER, RouteKind::AdBankWire, partner, attesters[0])
            .unwrap();
        self.add_route(&f, WALLET, RouteKind::Wallet, wallet, None)
            .unwrap();
        self.add_route(&f, OTHER_PARTNER, RouteKind::Rda, other, attesters[1])
            .unwrap();
        self.fund(&f, amount).unwrap();
        Party {
            f,
            spender,
            guardian,
            attester,
            other_attester,
            relayer,
        }
    }

    pub fn party(&mut self) -> Party {
        self.party_funded(FUNDED)
    }

    pub fn claim(&self, p: &Party, number: u64) -> Claim {
        self.read(claim_address(p.f.allowance, number))
    }

    pub fn state(&self, p: &Party, number: u64) -> ClaimState {
        self.claim(p, number).state
    }

    pub fn destination_of(&self, p: &Party, route: u8) -> Pubkey {
        self.route(route_address(p.f.allowance, route)).destination
    }

    pub fn balance_of_route(&self, p: &Party, route: u8) -> u64 {
        self.token_balance(self.destination_of(p, route))
    }

    fn write<T: AccountSerialize>(&mut self, address: Pubkey, state: &T) {
        let mut bytes = Vec::new();
        state.try_serialize(&mut bytes).unwrap();
        let mut account = self.svm.get_account(&address).unwrap();
        account.data[..bytes.len()].copy_from_slice(&bytes);
        self.svm.set_account(address, account).unwrap();
    }

    pub fn edit_config(&mut self, edit: impl FnOnce(&mut Config)) {
        let mut state: Config = self.read(config_address());
        edit(&mut state);
        self.write(config_address(), &state);
    }

    pub fn edit_route(&mut self, p: &Party, number: u8, edit: impl FnOnce(&mut Route)) {
        let address = route_address(p.f.allowance, number);
        let mut state = self.route(address);
        edit(&mut state);
        self.write(address, &state);
    }

    /// Sends as the relayer, with `signer` signing for its role.
    pub fn send_as(&mut self, p: &Party, ix: Instruction, signer: &Keypair) -> Sending {
        self.send(&[ix], &[&p.relayer, signer])
    }

    pub fn request_numbered(&mut self, p: &Party, number: u64, route: u8, amount: u64) -> Sending {
        let accounts = request_accounts(self, p, p.spender.pubkey(), route, number);
        let ix = request_ix(accounts, number, amount, BILLER);
        self.send_as(p, ix, &p.spender)
    }

    /// The spender asks, with the next number.
    pub fn request(&mut self, p: &Party, route: u8, amount: u64) -> Sending {
        let number = self.allowance(&p.f).next_claim;
        self.request_numbered(p, number, route, amount)
    }

    /// A request that has to succeed; returns the claim's number.
    pub fn requested(&mut self, p: &Party, route: u8, amount: u64) -> u64 {
        let number = self.allowance(&p.f).next_claim;
        self.request_numbered(p, number, route, amount).unwrap();
        number
    }

    pub fn approve(&mut self, p: &Party, number: u64) -> Sending {
        let claim = self.claim(p, number);
        let accounts = approve_accounts(self, p, number);
        let ix = approve_ix(accounts, claim.amount, claim.route, claim.biller_hash);
        self.send_as(p, ix, &p.guardian)
    }

    pub fn reject(&mut self, p: &Party, number: u64) -> Sending {
        let ix = reject_ix(reject_accounts(p, number));
        self.send_as(p, ix, &p.guardian)
    }

    pub fn cancel(&mut self, p: &Party, number: u64) -> Sending {
        let ix = cancel_ix(cancel_accounts(p, p.f.sender.pubkey(), number));
        self.send_as(p, ix, &p.f.sender)
    }

    pub fn expire(&mut self, p: &Party, number: u64) -> Sending {
        let ix = expire_ix(expire_accounts(p, number));
        self.send(&[ix], &[&p.relayer])
    }

    pub fn capture_amount(&mut self, p: &Party, number: u64, amount: u64) -> Sending {
        let accounts = capture_accounts(self, p, number);
        let ix = capture_ix(accounts, amount);
        self.send_as(p, ix, &p.attester)
    }

    pub fn capture(&mut self, p: &Party, number: u64) -> Sending {
        let amount = self.claim(p, number).amount;
        self.capture_amount(p, number, amount)
    }

    pub fn confirm(&mut self, p: &Party, number: u64) -> Sending {
        let ix = confirm_ix(confirm_accounts(self, p, number), RECEIPT);
        self.send_as(p, ix, &p.attester)
    }

    pub fn fail(&mut self, p: &Party, number: u64) -> Sending {
        let ix = fail_ix(fail_accounts(self, p, number), 3);
        self.send_as(p, ix, &p.attester)
    }

    pub fn refund(&mut self, p: &Party, number: u64) -> Sending {
        let ix = refund_ix(refund_accounts(self, p, number));
        self.send_as(p, ix, &p.attester)
    }

    pub fn close(&mut self, p: &Party, number: u64) -> Sending {
        let ix = close_ix(close_accounts(self, p, number));
        self.send(&[ix], &[&p.relayer])
    }

    /// A claim on `route` brought to `state` through the program's own instructions.
    pub fn claim_in(&mut self, p: &Party, route: u8, state: ClaimState) -> u64 {
        use ClaimState::*;
        let amount = match state {
            Requested | Rejected => THRESHOLD + USDC,
            _ => 80 * USDC,
        };
        let n = self.requested(p, route, amount);
        match state {
            Requested | Approved | Released => {}
            Rejected => drop(self.reject(p, n).unwrap()),
            Cancelled => drop(self.cancel(p, n).unwrap()),
            Expired => {
                self.advance(allowance_vault::CLAIM_LIFETIME_SECONDS);
                self.expire(p, n).unwrap();
            }
            PartnerConfirmed | PayoutFailed | Refunded => {
                self.capture(p, n).unwrap();
                match state {
                    PartnerConfirmed => drop(self.confirm(p, n).unwrap()),
                    PayoutFailed => drop(self.fail(p, n).unwrap()),
                    _ => drop(self.refund(p, n).unwrap()),
                }
            }
        }
        if state == Released && route != WALLET {
            self.capture(p, n).unwrap();
        }
        assert_eq!(self.state(p, n), state);
        n
    }
}

fn build(accounts: impl ToAccountMetas, data: impl InstructionData) -> Instruction {
    Instruction::new_with_bytes(program_id(), &data.data(), accounts.to_account_metas(None))
}

pub fn create_config_accounts(authority: Pubkey) -> accounts::CreateConfig {
    accounts::CreateConfig {
        authority,
        config: config_address(),
        program_data: program_data_address(),
        system_program: system_program::ID,
        event_authority: event_authority(),
        program: program_id(),
    }
}

pub fn create_config_ix(accounts: accounts::CreateConfig, pause_authority: Pubkey) -> Instruction {
    build(accounts, instruction::CreateConfig { pause_authority })
}

pub fn request_accounts(
    world: &World,
    p: &Party,
    requester: Pubkey,
    route: u8,
    number: u64,
) -> accounts::RequestClaim {
    request_accounts_to(p, requester, route, world.destination_of(p, route), number)
}

/// [`request_accounts`] with the destination given, so nothing is read from the chain.
pub fn request_accounts_to(
    p: &Party,
    requester: Pubkey,
    route: u8,
    destination: Pubkey,
    number: u64,
) -> accounts::RequestClaim {
    accounts::RequestClaim {
        requester,
        config: config_address(),
        allowance: p.f.allowance,
        route: route_address(p.f.allowance, route),
        claim: claim_address(p.f.allowance, number),
        rent_reserve: p.f.reserve,
        mint: p.f.mint,
        vault: p.f.vault,
        destination,
        token_program: TOKEN,
        system_program: system_program::ID,
        event_authority: event_authority(),
        program: program_id(),
    }
}

pub fn request_ix(
    accounts: accounts::RequestClaim,
    number: u64,
    amount: u64,
    biller_hash: [u8; 32],
) -> Instruction {
    build(
        accounts,
        instruction::RequestClaim {
            number,
            amount,
            biller_hash,
        },
    )
}

/// The claim's route number, read from the chain.
fn route_of(world: &World, p: &Party, number: u64) -> u8 {
    world.route(world.claim(p, number).route).number
}

pub fn approve_accounts(world: &World, p: &Party, number: u64) -> accounts::ApproveClaim {
    let route = route_of(world, p, number);
    approve_accounts_on(p, number, route, world.destination_of(p, route))
}

pub fn approve_accounts_on(
    p: &Party,
    number: u64,
    route: u8,
    destination: Pubkey,
) -> accounts::ApproveClaim {
    accounts::ApproveClaim {
        guardian: p.guardian.pubkey(),
        config: config_address(),
        allowance: p.f.allowance,
        route: route_address(p.f.allowance, route),
        claim: claim_address(p.f.allowance, number),
        mint: p.f.mint,
        vault: p.f.vault,
        destination,
        token_program: TOKEN,
        event_authority: event_authority(),
        program: program_id(),
    }
}

pub fn approve_ix(
    accounts: accounts::ApproveClaim,
    amount: u64,
    route: Pubkey,
    biller_hash: [u8; 32],
) -> Instruction {
    build(
        accounts,
        instruction::ApproveClaim {
            amount,
            route,
            biller_hash,
        },
    )
}

pub fn reject_accounts(p: &Party, number: u64) -> accounts::RejectClaim {
    accounts::RejectClaim {
        guardian: p.guardian.pubkey(),
        allowance: p.f.allowance,
        claim: claim_address(p.f.allowance, number),
        event_authority: event_authority(),
        program: program_id(),
    }
}

pub fn reject_ix(accounts: accounts::RejectClaim) -> Instruction {
    build(accounts, instruction::RejectClaim {})
}

pub fn cancel_accounts(p: &Party, canceller: Pubkey, number: u64) -> accounts::CancelClaim {
    accounts::CancelClaim {
        canceller,
        allowance: p.f.allowance,
        claim: claim_address(p.f.allowance, number),
        event_authority: event_authority(),
        program: program_id(),
    }
}

pub fn cancel_ix(accounts: accounts::CancelClaim) -> Instruction {
    build(accounts, instruction::CancelClaim {})
}

pub fn expire_accounts(p: &Party, number: u64) -> accounts::ExpireClaim {
    accounts::ExpireClaim {
        allowance: p.f.allowance,
        claim: claim_address(p.f.allowance, number),
        event_authority: event_authority(),
        program: program_id(),
    }
}

pub fn expire_ix(accounts: accounts::ExpireClaim) -> Instruction {
    build(accounts, instruction::ExpireClaim {})
}

pub fn capture_accounts(world: &World, p: &Party, number: u64) -> accounts::CaptureClaim {
    let route = route_of(world, p, number);
    capture_accounts_on(p, number, route, world.destination_of(p, route))
}

pub fn capture_accounts_on(
    p: &Party,
    number: u64,
    route: u8,
    destination: Pubkey,
) -> accounts::CaptureClaim {
    accounts::CaptureClaim {
        attester: p.attester.pubkey(),
        config: config_address(),
        allowance: p.f.allowance,
        route: route_address(p.f.allowance, route),
        claim: claim_address(p.f.allowance, number),
        mint: p.f.mint,
        vault: p.f.vault,
        destination,
        token_program: TOKEN,
        event_authority: event_authority(),
        program: program_id(),
    }
}

pub fn capture_ix(accounts: accounts::CaptureClaim, amount: u64) -> Instruction {
    build(accounts, instruction::CaptureClaim { amount })
}

pub fn confirm_accounts(world: &World, p: &Party, number: u64) -> accounts::ConfirmPayout {
    confirm_accounts_on(p, number, world.claim(p, number).route)
}

/// `route` is the address of the claim's `Route`, here and in the builders below.
pub fn confirm_accounts_on(p: &Party, number: u64, route: Pubkey) -> accounts::ConfirmPayout {
    accounts::ConfirmPayout {
        allowance: p.f.allowance,
        attester: p.attester.pubkey(),
        route,
        claim: claim_address(p.f.allowance, number),
        event_authority: event_authority(),
        program: program_id(),
    }
}

pub fn confirm_ix(accounts: accounts::ConfirmPayout, receipt_hash: [u8; 32]) -> Instruction {
    build(accounts, instruction::ConfirmPayout { receipt_hash })
}

pub fn fail_accounts(world: &World, p: &Party, number: u64) -> accounts::FailPayout {
    fail_accounts_on(p, number, world.claim(p, number).route)
}

pub fn fail_accounts_on(p: &Party, number: u64, route: Pubkey) -> accounts::FailPayout {
    accounts::FailPayout {
        allowance: p.f.allowance,
        attester: p.attester.pubkey(),
        route,
        claim: claim_address(p.f.allowance, number),
        event_authority: event_authority(),
        program: program_id(),
    }
}

pub fn fail_ix(accounts: accounts::FailPayout, reason: u16) -> Instruction {
    build(accounts, instruction::FailPayout { reason })
}

pub fn refund_accounts(world: &World, p: &Party, number: u64) -> accounts::RefundClaim {
    refund_accounts_on(p, number, world.claim(p, number).route)
}

pub fn refund_accounts_on(p: &Party, number: u64, route: Pubkey) -> accounts::RefundClaim {
    accounts::RefundClaim {
        attester: p.attester.pubkey(),
        allowance: p.f.allowance,
        route,
        claim: claim_address(p.f.allowance, number),
        mint: p.f.mint,
        source: ata(p.attester.pubkey(), p.f.mint),
        vault: p.f.vault,
        token_program: TOKEN,
        event_authority: event_authority(),
        program: program_id(),
    }
}

pub fn refund_ix(accounts: accounts::RefundClaim) -> Instruction {
    build(accounts, instruction::RefundClaim {})
}

pub fn close_accounts(world: &World, p: &Party, number: u64) -> accounts::CloseClaim {
    close_accounts_on(p, number, world.claim(p, number).route)
}

pub fn close_accounts_on(p: &Party, number: u64, route: Pubkey) -> accounts::CloseClaim {
    accounts::CloseClaim {
        allowance: p.f.allowance,
        route,
        claim: claim_address(p.f.allowance, number),
        rent_reserve: p.f.reserve,
        event_authority: event_authority(),
        program: program_id(),
    }
}

pub fn close_ix(accounts: accounts::CloseClaim) -> Instruction {
    build(accounts, instruction::CloseClaim {})
}

/// A swapped account: what it is, the error code expected, and the swap.
pub type Swap<T> = (&'static str, u32, Box<dyn Fn(&mut T)>);
