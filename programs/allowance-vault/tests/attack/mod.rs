//! Random action sequences against an independent model of ADR 0016.
//!
//! A [`action::Step`] is drawn at random, [`harness::Harness`] turns it into an instruction,
//! [`model::Model`] says on its own whether it has to work, and [`check`] compares the chain with
//! both the model and the invariants after every step.
#![allow(dead_code)] // each test binary uses its own part

pub mod action;
pub mod check;
pub mod generate;
pub mod harness;
pub mod model;
mod model_claims;
mod model_rules;
pub mod repair;
pub mod runner;
pub mod thief;
