//! Builders for the rule-change and pause instructions.

use anchor_lang::{
    prelude::Pubkey,
    solana_program::{instruction::Instruction, system_program},
    InstructionData, Space, ToAccountMetas,
};
use solana_keypair::Keypair;
use solana_signer::Signer;

use allowance_vault::{
    accounts, instruction, AddRouteArgs, Change, ChangeKind, LimitsChange, PendingChange, Route,
    RouteKind, TightenArgs, LONG_DELAY_SECONDS, SHORT_DELAY_SECONDS, UNDO_WINDOW_SECONDS,
};

use super::*;

/// A day of the undo window: a real day, or its share of the demo window.
pub const WINDOW_DAY: i64 = UNDO_WINDOW_SECONDS / 7;

pub fn change_address(allowance: Pubkey) -> Pubkey {
    pda(&[b"change", allowance.as_ref()])
}

fn build(accounts: impl ToAccountMetas, data: impl InstructionData) -> Instruction {
    Instruction::new_with_bytes(program_id(), &data.data(), accounts.to_account_metas(None))
}

pub fn lower_cap(cap: u64) -> TightenArgs {
    TightenArgs {
        cap: Some(cap),
        ..Default::default()
    }
}

pub fn pause() -> TightenArgs {
    TightenArgs {
        pause: true,
        ..Default::default()
    }
}

pub fn revoke() -> TightenArgs {
    TightenArgs {
        revoke_spender: true,
        ..Default::default()
    }
}

pub fn no_limits() -> LimitsChange {
    LimitsChange {
        cap: None,
        threshold: None,
        resume: false,
        spender: None,
    }
}

pub fn raise_cap(cap: u64) -> LimitsChange {
    LimitsChange {
        cap: Some(cap),
        ..no_limits()
    }
}

/// The waits of the four kinds; a guardian change here replaces an existing guardian.
pub fn delay_of(kind: ChangeKind) -> i64 {
    match kind {
        ChangeKind::Limits | ChangeKind::Route => SHORT_DELAY_SECONDS,
        ChangeKind::Guardian | ChangeKind::WithdrawalWallet => LONG_DELAY_SECONDS,
    }
}

pub const KINDS: [ChangeKind; 4] = [
    ChangeKind::Limits,
    ChangeKind::Route,
    ChangeKind::Guardian,
    ChangeKind::WithdrawalWallet,
];

pub fn route_rent(world: &World) -> u64 {
    world
        .svm
        .minimum_balance_for_rent_exemption(8 + Route::INIT_SPACE)
}

pub fn change_rent(world: &World) -> u64 {
    world
        .svm
        .minimum_balance_for_rent_exemption(8 + PendingChange::INIT_SPACE)
}

/// The change account, if a tightening or undo has to be given it.
fn droppable(world: &World, p: &Party) -> Option<Pubkey> {
    world
        .allowance(&p.f)
        .queued
        .filter(|kind| kind.is_dropped_by_tightening())
        .map(|_| change_address(p.f.allowance))
}

pub fn tighten_accounts(world: &World, p: &Party) -> accounts::Tighten {
    accounts::Tighten {
        sender: p.f.sender.pubkey(),
        allowance: p.f.allowance,
        pending_change: droppable(world, p),
        event_authority: event_authority(),
        program: program_id(),
    }
}

pub fn tighten_ix(accounts: accounts::Tighten, args: TightenArgs) -> Instruction {
    build(accounts, instruction::Tighten { args })
}

pub fn disable_accounts(world: &World, p: &Party, route: u8) -> accounts::DisableRoute {
    accounts::DisableRoute {
        sender: p.f.sender.pubkey(),
        allowance: p.f.allowance,
        route: route_address(p.f.allowance, route),
        pending_change: droppable(world, p),
        event_authority: event_authority(),
        program: program_id(),
    }
}

pub fn disable_ix(accounts: accounts::DisableRoute) -> Instruction {
    build(accounts, instruction::DisableRoute {})
}

pub fn queue_accounts(p: &Party) -> accounts::QueueChange {
    accounts::QueueChange {
        sender: p.f.sender.pubkey(),
        allowance: p.f.allowance,
        pending_change: change_address(p.f.allowance),
        system_program: system_program::ID,
        event_authority: event_authority(),
        program: program_id(),
    }
}

pub fn queue_limits_ix(accounts: accounts::QueueChange, change: LimitsChange) -> Instruction {
    build(accounts, instruction::QueueLimits { change })
}

pub fn queue_guardian_ix(accounts: accounts::QueueChange, guardian: Option<Pubkey>) -> Instruction {
    build(accounts, instruction::QueueGuardian { guardian })
}

pub fn queue_wallet_ix(accounts: accounts::QueueChange, wallet: Pubkey) -> Instruction {
    build(accounts, instruction::QueueWithdrawalWallet { wallet })
}

pub fn queue_route_accounts(p: &Party, destination: Pubkey) -> accounts::QueueRoute {
    accounts::QueueRoute {
        sender: p.f.sender.pubkey(),
        allowance: p.f.allowance,
        destination,
        pending_change: change_address(p.f.allowance),
        system_program: system_program::ID,
        event_authority: event_authority(),
        program: program_id(),
    }
}

pub fn queue_route_ix(accounts: accounts::QueueRoute, args: AddRouteArgs) -> Instruction {
    build(accounts, instruction::QueueRoute { args })
}

pub fn apply_accounts(p: &Party) -> accounts::ApplyChange {
    accounts::ApplyChange {
        allowance: p.f.allowance,
        sender: p.f.sender.pubkey(),
        pending_change: change_address(p.f.allowance),
        event_authority: event_authority(),
        program: program_id(),
    }
}

pub fn apply_route_accounts(world: &World, p: &Party) -> accounts::ApplyRoute {
    let pending: PendingChange = world.read(change_address(p.f.allowance));
    let Change::Route { destination, .. } = pending.change else {
        panic!("no route is queued");
    };
    accounts::ApplyRoute {
        allowance: p.f.allowance,
        sender: p.f.sender.pubkey(),
        pending_change: change_address(p.f.allowance),
        destination,
        route: route_address(p.f.allowance, world.allowance(&p.f).next_route),
        system_program: system_program::ID,
        event_authority: event_authority(),
        program: program_id(),
    }
}

pub fn apply_limits_ix(accounts: accounts::ApplyChange) -> Instruction {
    build(accounts, instruction::ApplyLimits {})
}

pub fn apply_guardian_ix(accounts: accounts::ApplyChange) -> Instruction {
    build(accounts, instruction::ApplyGuardian {})
}

pub fn apply_wallet_ix(accounts: accounts::ApplyChange) -> Instruction {
    build(accounts, instruction::ApplyWithdrawalWallet {})
}

pub fn apply_route_ix(accounts: accounts::ApplyRoute) -> Instruction {
    build(accounts, instruction::ApplyRoute {})
}

pub fn cancel_change_accounts(p: &Party, canceller: Pubkey) -> accounts::CancelChange {
    accounts::CancelChange {
        canceller,
        allowance: p.f.allowance,
        sender: p.f.sender.pubkey(),
        pending_change: change_address(p.f.allowance),
        event_authority: event_authority(),
        program: program_id(),
    }
}

pub fn cancel_change_ix(accounts: accounts::CancelChange) -> Instruction {
    build(accounts, instruction::CancelChange {})
}

pub fn undo_accounts(world: &World, p: &Party, guardian: Pubkey) -> accounts::UndoTightening {
    accounts::UndoTightening {
        guardian,
        allowance: p.f.allowance,
        sender: p.f.sender.pubkey(),
        pending_change: droppable(world, p),
        event_authority: event_authority(),
        program: program_id(),
    }
}

pub fn undo_ix(accounts: accounts::UndoTightening) -> Instruction {
    build(accounts, instruction::UndoTightening {})
}

pub fn resign_accounts(p: &Party, guardian: Pubkey) -> accounts::Resign {
    accounts::Resign {
        guardian,
        allowance: p.f.allowance,
        event_authority: event_authority(),
        program: program_id(),
    }
}

pub fn resign_ix(accounts: accounts::Resign) -> Instruction {
    build(accounts, instruction::Resign {})
}

pub fn cancel_resignation_ix(accounts: accounts::Resign) -> Instruction {
    build(accounts, instruction::CancelResignation {})
}

pub fn finish_resignation_ix(p: &Party) -> Instruction {
    let accounts = accounts::FinishResignation {
        allowance: p.f.allowance,
        event_authority: event_authority(),
        program: program_id(),
    };
    build(accounts, instruction::FinishResignation {})
}

pub fn pause_accounts(authority: Pubkey) -> accounts::ProgramPause {
    accounts::ProgramPause {
        pause_authority: authority,
        config: config_address(),
        event_authority: event_authority(),
        program: program_id(),
    }
}

pub fn set_pause_ix(accounts: accounts::ProgramPause, seconds: i64) -> Instruction {
    build(accounts, instruction::SetProgramPause { seconds })
}

pub fn lift_pause_ix(accounts: accounts::ProgramPause) -> Instruction {
    build(accounts, instruction::LiftProgramPause {})
}

impl World {
    /// A world with a `Config` whose pause authority the test holds.
    pub fn with_pause_authority() -> (Self, Keypair) {
        let mut world = Self::new();
        let upgrade = world.funded_keypair();
        world.set_upgrade_authority(upgrade.pubkey());
        let authority = world.funded_keypair();
        world.create_config(&upgrade, authority.pubkey()).unwrap();
        (world, authority)
    }

    pub fn set_program_pause(&mut self, authority: &Keypair, seconds: i64) -> Sending {
        let ix = set_pause_ix(pause_accounts(authority.pubkey()), seconds);
        self.send(&[ix], &[authority])
    }

    pub fn lift_program_pause(&mut self, authority: &Keypair) -> Sending {
        let ix = lift_pause_ix(pause_accounts(authority.pubkey()));
        self.send(&[ix], &[authority])
    }

    pub fn tighten(&mut self, p: &Party, args: TightenArgs) -> Sending {
        let ix = tighten_ix(tighten_accounts(self, p), args);
        self.send_as(p, ix, &p.f.sender)
    }

    pub fn disable(&mut self, p: &Party, route: u8) -> Sending {
        let ix = disable_ix(disable_accounts(self, p, route));
        self.send_as(p, ix, &p.f.sender)
    }

    pub fn queue_limits(&mut self, p: &Party, change: LimitsChange) -> Sending {
        let ix = queue_limits_ix(queue_accounts(p), change);
        self.send_as(p, ix, &p.f.sender)
    }

    pub fn queue_guardian(&mut self, p: &Party, guardian: Option<Pubkey>) -> Sending {
        let ix = queue_guardian_ix(queue_accounts(p), guardian);
        self.send_as(p, ix, &p.f.sender)
    }

    pub fn queue_wallet(&mut self, p: &Party, wallet: Pubkey) -> Sending {
        let ix = queue_wallet_ix(queue_accounts(p), wallet);
        self.send_as(p, ix, &p.f.sender)
    }

    pub fn queue_route(
        &mut self,
        p: &Party,
        kind: RouteKind,
        destination: Pubkey,
        attester: Option<Pubkey>,
    ) -> Sending {
        let ix = queue_route_ix(
            queue_route_accounts(p, destination),
            AddRouteArgs { kind, attester },
        );
        self.send_as(p, ix, &p.f.sender)
    }

    /// Queues some valid change of `kind`.
    pub fn queue(&mut self, p: &Party, kind: ChangeKind) {
        match kind {
            ChangeKind::Limits => self.queue_limits(p, raise_cap(CAP + USDC)),
            ChangeKind::Route => {
                let destination = self.destination(p.f.mint);
                self.queue_route(p, RouteKind::Wallet, destination, None)
            }
            ChangeKind::Guardian => self.queue_guardian(p, Some(Keypair::new().pubkey())),
            ChangeKind::WithdrawalWallet => self.queue_wallet(p, Keypair::new().pubkey()),
        }
        .unwrap();
    }

    /// Applies what is queued, paid for by the relayer alone.
    pub fn apply(&mut self, p: &Party) -> Sending {
        let kind = self.allowance(&p.f).queued.expect("nothing is queued");
        let ix = self.apply_instruction(p, kind);
        self.send(&[ix], &[&p.relayer])
    }

    pub fn apply_instruction(&self, p: &Party, kind: ChangeKind) -> Instruction {
        match kind {
            ChangeKind::Limits => apply_limits_ix(apply_accounts(p)),
            ChangeKind::Route => apply_route_ix(apply_route_accounts(self, p)),
            ChangeKind::Guardian => apply_guardian_ix(apply_accounts(p)),
            ChangeKind::WithdrawalWallet => apply_wallet_ix(apply_accounts(p)),
        }
    }

    pub fn cancel_change(&mut self, p: &Party, who: &Keypair) -> Sending {
        let ix = cancel_change_ix(cancel_change_accounts(p, who.pubkey()));
        self.send_as(p, ix, who)
    }

    pub fn undo(&mut self, p: &Party) -> Sending {
        let ix = undo_ix(undo_accounts(self, p, p.guardian.pubkey()));
        self.send_as(p, ix, &p.guardian)
    }

    pub fn resign(&mut self, p: &Party) -> Sending {
        let ix = resign_ix(resign_accounts(p, p.guardian.pubkey()));
        self.send_as(p, ix, &p.guardian)
    }

    pub fn cancel_resignation(&mut self, p: &Party) -> Sending {
        let ix = cancel_resignation_ix(resign_accounts(p, p.guardian.pubkey()));
        self.send_as(p, ix, &p.guardian)
    }

    pub fn finish_resignation(&mut self, p: &Party) -> Sending {
        let ix = finish_resignation_ix(p);
        self.send(&[ix], &[&p.relayer])
    }

    /// The change account is gone and the slot is free.
    pub fn nothing_queued(&self, p: &Party) -> bool {
        self.allowance(&p.f).queued.is_none() && self.lamports(change_address(p.f.allowance)) == 0
    }
}
