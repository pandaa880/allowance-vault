//! The one definition of which period a time falls in.

use anchor_lang::prelude::*;

use crate::error::VaultError;

/// Index of the period holding `now`: `(now - anchor) / length`.
///
/// # Errors
/// Fails before the anchor, for a length that is not positive, and on overflow.
pub fn period_index(now: i64, anchor: i64, length: i64) -> Result<u64> {
    // Checked first: division rounds toward zero, so `anchor - 1` would read as period 0.
    require!(now >= anchor, VaultError::BeforePeriodAnchor);
    require!(length > 0, VaultError::PeriodLengthOutOfBounds);
    let index = now
        .checked_sub(anchor)
        .and_then(|elapsed| elapsed.checked_div(length))
        .ok_or(VaultError::MathOverflow)?;
    Ok(u64::try_from(index).map_err(|_| VaultError::MathOverflow)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    const START: i64 = 1_700_000_000;
    const LENGTH: i64 = 2_592_000;
    const END: i64 = START + LENGTH;

    #[test]
    fn a_time_before_the_anchor_is_refused() {
        assert_eq!(
            period_index(START - 1, START, LENGTH),
            Err(VaultError::BeforePeriodAnchor.into())
        );
    }

    #[test]
    fn the_anchor_opens_period_zero() {
        assert_eq!(period_index(START, START, LENGTH), Ok(0));
    }

    #[test]
    fn the_last_second_is_still_period_zero() {
        assert_eq!(period_index(END - 1, START, LENGTH), Ok(0));
    }

    #[test]
    fn the_end_opens_period_one() {
        assert_eq!(period_index(END, START, LENGTH), Ok(1));
    }

    #[test]
    fn a_zero_length_is_refused() {
        assert!(period_index(START, START, 0).is_err());
    }

    #[test]
    fn an_overflowing_difference_is_refused() {
        assert_eq!(
            period_index(i64::MAX, i64::MIN, LENGTH),
            Err(VaultError::MathOverflow.into())
        );
    }
}
