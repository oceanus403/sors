use super::*;

const B: u64 = 4_000_000;

#[test]
fn normative_example() {
    let q0 = [0i64; 4];
    let l0 = [0u64; 4];
    assert_eq!(reserve_bound(B, 4).unwrap(), 1_500_000);
    let p = project_prices(&q0, B).unwrap();
    assert_eq!(p.denominator, 16_000_000);
    assert_eq!(&p.numerators[..4], &[4_000_000; 4]);

    let buy = quote_trade(&q0, &l0, B, 0, 0b0001, 1_000_000, Side::Buy).unwrap();
    assert_eq!(buy.gross, 343_750);
    assert_eq!(buy.cash, 343_750);
    assert_eq!(&buy.q_next[..4], &[1_000_000, 0, 0, 0]);
    let p = project_prices(&buy.q_next[..4], B).unwrap();
    // 7/16, 3/16, 3/16, 3/16
    for (i, want) in [7u128, 3, 3, 3].into_iter().enumerate() {
        assert_eq!(p.numerators[i] * 16, want * p.denominator);
    }

    let sell = quote_trade(
        &buy.q_next[..4],
        &buy.l_next[..4],
        B,
        0,
        0b0001,
        1_000_000,
        Side::Sell,
    )
    .unwrap();
    assert_eq!(sell.gross, -343_750);
    assert_eq!(&sell.q_next[..4], &q0);

    let buy_fee = quote_trade(&q0, &l0, B, 20, 0b0001, 1_000_000, Side::Buy).unwrap();
    assert_eq!((buy_fee.fee, buy_fee.cash), (688, 344_438));
    let sell_fee = quote_trade(
        &buy.q_next[..4],
        &buy.l_next[..4],
        B,
        20,
        0b0001,
        1_000_000,
        Side::Sell,
    )
    .unwrap();
    assert_eq!((sell_fee.fee, sell_fee.cash), (688, 343_062));
}

#[test]
fn signed_ceiling() {
    assert_eq!(signed_ceil_div(7, 2).unwrap(), 4);
    assert_eq!(signed_ceil_div(-7, 2).unwrap(), -3);
    assert_eq!(signed_ceil_div(-6, 2).unwrap(), -3);
    assert_eq!(signed_ceil_div(6, 2).unwrap(), 3);
    assert_eq!(signed_ceil_div(-1, 3).unwrap(), 0);
    assert!(signed_ceil_div(1, 0).is_err());
}

#[test]
fn translation_invariance() {
    let q = [3_000_000i64, -2_000_000, 500_000];
    let shifted = [4_000_000i64, -1_000_000, 1_500_000];
    assert_eq!(cost_delta(&q, &shifted, B).unwrap(), 1_000_000);
}

#[test]
fn prices_sum_to_one_and_can_hit_zero() {
    let q = [10_000_000i64, 0, 0];
    let p = project_prices(&q, B).unwrap();
    assert_eq!(p.numerators[..3].iter().sum::<u128>(), p.denominator);
    assert_eq!(
        &p.numerators[..3],
        &[1, 0, 0].map(|x: u128| x * p.denominator)
    );
}

#[test]
fn winner_partition() {
    let strikes = [100u64, 200, 300];
    assert_eq!(winner_index(&strikes, 0).unwrap(), 0);
    assert_eq!(winner_index(&strikes, 100).unwrap(), 0);
    assert_eq!(winner_index(&strikes, 101).unwrap(), 1);
    assert_eq!(winner_index(&strikes, 300).unwrap(), 2);
    assert_eq!(winner_index(&strikes, u64::MAX).unwrap(), 3);
    assert!(validate_strikes(&[100, 100]).is_err());
    assert!(validate_strikes(&[0, 1]).is_err());
}

#[test]
fn lp_exit_rounding() {
    assert_eq!(quote_lp_exit(1_000, 400, 3, 1).unwrap(), 200);
    assert_eq!(quote_lp_exit(1_000, 401, 3, 1).unwrap(), 199);
    assert_eq!(quote_lp_exit(1_000, 401, 3, 3).unwrap(), 599);
    assert!(quote_lp_exit(100, 101, 3, 1).is_err());
    assert!(quote_lp_exit(100, 0, 3, 4).is_err());
}

#[test]
fn rejects_bad_inputs() {
    let q = [0i64; 4];
    let l = [0u64; 4];
    assert_eq!(
        quote_trade(&q, &l, B, 0, 0b1111, 1, Side::Buy),
        Err(MathError::InvalidMask)
    );
    assert_eq!(
        quote_trade(&q, &l, B, 0, 0, 1, Side::Buy),
        Err(MathError::InvalidMask)
    );
    assert_eq!(
        quote_trade(&q, &l, B, 0, 0b1_0000, 1, Side::Buy),
        Err(MathError::InvalidMask)
    );
    assert_eq!(
        quote_trade(&q, &l, B, 0, 1, 0, Side::Buy),
        Err(MathError::InvalidAmount)
    );
    assert_eq!(
        quote_trade(&q, &l, B, 0, 1, 1, Side::Sell),
        Err(MathError::LiabilityBound)
    );
    assert_eq!(
        quote_trade(&q, &l, B, 101, 1, 1, Side::Buy),
        Err(MathError::InvalidFee)
    );
    assert_eq!(
        quote_trade(&q, &l, 999_999, 0, 1, 1, Side::Buy),
        Err(MathError::InvalidLiquidity)
    );
    assert_eq!(project_prices(&[0], B), Err(MathError::InvalidOutcomeCount));
}

#[test]
fn extreme_bounds_do_not_overflow() {
    let q = [
        MAX_QUANTITY as i64,
        -(MAX_QUANTITY as i64),
        0,
        0,
        0,
        0,
        0,
        MAX_QUANTITY as i64 - 1,
    ];
    let l = [MAX_QUANTITY, 0, 0, 0, 0, 0, 0, MAX_QUANTITY - 1];
    project_prices(&q, MIN_B).unwrap();
    project_prices(&q, MAX_B).unwrap();
    quote_trade(&q, &l, MAX_B, 100, 0b1000_0000, 1, Side::Buy).unwrap();
    quote_trade(&q, &l, MIN_B, 100, 0b0000_0001, MAX_QUANTITY, Side::Sell).unwrap();
}

#[test]
fn oversized_starting_liability_rejected() {
    let q = [0i64; 4];
    let l = [MAX_QUANTITY + 1, 0, 0, 0];
    for (mask, side) in [(0b0010, Side::Buy), (0b0001, Side::Sell)] {
        assert_eq!(
            quote_trade(&q, &l, 4_000_000, 0, mask, 1, side),
            Err(MathError::LiabilityBound)
        );
    }
}
