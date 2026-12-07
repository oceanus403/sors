#![forbid(unsafe_code)]

mod flows;
mod lmsr;
mod market;
mod metrics;

use market::{Market, Model, Order, FEE_BPS, SHARED_B};
use serde_json::{json, Value};
use sors_math::{
    all_mask, check_solvency, maximum_liability, reserve_bound, validate_wrapper_mask, Side,
    MAX_ATOMS,
};
use std::{env, fs, path::PathBuf};

const SCHEMA_VERSION: u64 = 1;
const FIXTURE_QUANTITY: u64 = 1_000_000;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = env::args().skip(1);
    let usage = "usage: sors-research --seed <u64> --output <path>";
    if args.next().as_deref() != Some("--seed") {
        return Err(usage.into());
    }
    let seed: u64 = args.next().ok_or(usage)?.parse()?;
    if args.next().as_deref() != Some("--output") {
        return Err(usage.into());
    }
    let output = PathBuf::from(args.next().ok_or(usage)?);
    if args.next().is_some() {
        return Err(usage.into());
    }
    fs::write(output, render(seed))?;
    Ok(())
}

fn render(seed: u64) -> String {
    let partitions = [2, 4, 8].map(|n| partition(seed, n));
    let mut lines = vec![
        format!("  \"schema_version\": {SCHEMA_VERSION},"),
        format!("  \"seed\": \"{seed}\","),
        "  \"order_flow_type\": \"synthetic\",".to_owned(),
        format!("  \"fee_bps\": {FEE_BPS},"),
        "  \"partitions\": [".to_owned(),
    ];
    for (i, partition) in partitions.into_iter().enumerate() {
        if i > 0 {
            lines.last_mut().unwrap().push(',');
        }
        lines.push("    {".to_owned());
        let fields = partition.as_object().unwrap();
        for (key, value) in fields {
            if key != "flows" {
                lines.push(format!("      \"{key}\": {value},"));
            }
        }
        lines.push("      \"flows\": [".to_owned());
        let flows = fields["flows"].as_array().unwrap();
        for (i, flow) in flows.iter().enumerate() {
            let comma = if i + 1 == flows.len() { "" } else { "," };
            lines.push(format!("        {flow}{comma}"));
        }
        lines.push("      ]".to_owned());
        lines.push("    }".to_owned());
    }
    lines.push("  ]".to_owned());
    format!("{{\n{}\n}}\n", lines.join("\n"))
}

fn partition(seed: u64, n: usize) -> Value {
    let catalog = flows::catalog(n);
    let (strikes, prices) = flows::strikes_and_terminal_prices(n);
    let config = Model::ALL.map(|model| {
        let mut config = Market::new(model, n, &catalog).config();
        config["model"] = json!(model.name());
        config["initial_singleton_buy_depth_at_10pp"] = json!(metrics::depth(model, n, &catalog));
        config
    });
    let flows: Vec<_> = flows::flows(seed, n, &catalog).into_iter().map(|flow| {
        let raw = Model::ALL.map(|model| metrics::run(model, n, &catalog, &strikes, &prices, &flow.orders, FEE_BPS));
        let (matched_indices, matched) = matched_replay(n, &catalog, &strikes, &prices, &flow.orders, &raw);
        let runs: Vec<_> = Model::ALL.into_iter().zip(raw).zip(matched).map(|((model, raw), matched)| {
            json!({ "model": model.name(), "all_orders": raw.json, "matched_orders": matched.json })
        }).collect();
        let orders: Vec<_> = flow.orders.iter().map(|order| json!({
            "mask": order.mask, "quantity": order.amount,
            "side": if order.side == Side::Buy { "buy" } else { "sell" },
            "limit": order.limit.to_string(),
        })).collect();
        json!({ "name": flow.name, "orders": orders, "matched_order_indices": matched_indices, "models": runs })
    }).collect();
    let witness = metrics::run(
        Model::SharedQuadratic,
        n,
        &catalog,
        &strikes,
        &prices,
        &[Order::new(1, SHARED_B, Side::Buy)],
        0,
    );
    json!({
        "n": n, "strikes": strikes, "terminal_prices": prices, "claim_masks": catalog, "model_configs": config,
        "fully_collateralized_binary_books": collateral_fixture(n, &catalog),
        "quadratic_bound_witness": {
            "order": {"side": "buy", "mask": 1, "quantity": SHARED_B}, "fee_bps": 0,
            "worst_loss": witness.json["worst_lp_loss_before_fees_across_path_and_winners"],
            "terminal_by_winner": witness.json["terminal_by_winner"]
        },
        "flows": flows,
    })
}

fn matched_replay(
    n: usize,
    catalog: &[u16],
    strikes: &[u64],
    prices: &[u64],
    orders: &[Order],
    raw: &[metrics::Run; 4],
) -> (Vec<usize>, [metrics::Run; 4]) {
    let mut indices: Vec<_> = (0..orders.len())
        .filter(|&i| raw.iter().all(|run| run.accepted[i]))
        .collect();
    loop {
        let selected: Vec<_> = indices.iter().map(|&i| orders[i]).collect();
        let replay = Model::ALL
            .map(|model| metrics::run(model, n, catalog, strikes, prices, &selected, FEE_BPS));
        if replay.iter().all(|r| r.accepted.iter().all(|&ok| ok)) {
            return (indices, replay);
        }
        let mut i = 0;
        indices.retain(|_| {
            let keep = replay.iter().all(|r| r.accepted[i]);
            i += 1;
            keep
        });
    }
}

fn collateral_fixture(n: usize, catalog: &[u16]) -> Value {
    let mut atomic = [0u64; MAX_ATOMS];
    let mut escrow = [0u64; MAX_ATOMS];
    let mut isolated = 0u64;
    for &mask in catalog {
        isolated = isolated.checked_add(FIXTURE_QUANTITY).unwrap();
        let wrapper = mask.count_ones() > 1;
        if wrapper {
            validate_wrapper_mask(mask, n).unwrap();
        }
        for i in 0..n {
            if mask & (1 << i) != 0 {
                atomic[i] = atomic[i].checked_add(FIXTURE_QUANTITY).unwrap();
                if wrapper {
                    escrow[i] = escrow[i].checked_add(FIXTURE_QUANTITY).unwrap();
                }
            }
        }
    }
    let liability = maximum_liability(&atomic[..n]).unwrap();
    check_solvency(liability, &atomic[..n]).unwrap();
    let isolated_atoms = FIXTURE_QUANTITY
        .checked_mul(u64::try_from(n).unwrap())
        .unwrap();
    let split_vault = reserve_bound(SHARED_B, n)
        .unwrap()
        .checked_add(FIXTURE_QUANTITY)
        .unwrap();
    let split_l = [FIXTURE_QUANTITY; MAX_ATOMS];
    let merged_vault = split_vault.checked_sub(FIXTURE_QUANTITY).unwrap();
    for &qty in &split_l[..n] {
        assert_eq!(qty.checked_sub(FIXTURE_QUANTITY), Some(0));
    }
    check_solvency(split_vault, &split_l[..n]).unwrap();
    check_solvency(merged_vault, &[0; MAX_ATOMS][..n]).unwrap();
    json!({
        "one_equal_yes_position_per_catalog_mask": {
            "quantity_per_mask": FIXTURE_QUANTITY,
            "payout_across_common_winners": &atomic[..n],
            "underlying_atoms_in_wrapper_escrows": &escrow[..n],
            "isolated_pair_backing": isolated, "shared_maximum_liability": liability,
            "difference_excluding_amm_seed": isolated.checked_sub(liability).unwrap(),
        },
        "complete_set_conversion": {
            "quantity_per_atom": FIXTURE_QUANTITY, "isolated_pair_backing": isolated_atoms,
            "shared_backing_before_merge": FIXTURE_QUANTITY, "shared_backing_after_merge": 0,
            "shared_collateral_released_at_par": split_vault.checked_sub(merged_vault).unwrap(),
            "isolated_collateral_released_with_yes_legs_only": 0,
        },
        "complete_mask": all_mask(n).unwrap(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use market::Reject;
    use sors_math::{MathError, MAX_QUANTITY};

    #[test]
    fn deterministic_report_and_seeded_order_change() {
        let report = render(1701);
        assert_eq!(report.as_bytes(), render(1701).as_bytes());
        let parsed: Value = serde_json::from_str(&report).unwrap();
        let different: Value = serde_json::from_str(&render(1702)).unwrap();
        assert_eq!(parsed["schema_version"], SCHEMA_VERSION);
        assert_eq!(parsed["order_flow_type"], "synthetic");
        assert_ne!(
            parsed["partitions"][1]["flows"][0]["orders"],
            different["partitions"][1]["flows"][0]["orders"]
        );
    }

    #[test]
    fn quadratic_worst_losses_attain_bound_and_prices_are_exact() {
        for n in [2, 4, 8] {
            let catalog = flows::catalog(n);
            let mut market = Market::new(Model::SharedQuadratic, n, &catalog);
            let reserve = reserve_bound(SHARED_B, n).unwrap();
            let q = market
                .execute(Order::new(1, SHARED_B, Side::Buy), 0)
                .unwrap();
            assert_eq!(q.cash, SHARED_B - reserve);
            assert_eq!(market.settlement(0), (0, SHARED_B));
            assert_eq!(market.settlement(1), (SHARED_B, 0));
            let (prices, d) = market.quote_prices();
            for (&mask, p) in catalog.iter().zip(prices) {
                let expected = if mask & 1 == 1 { d } else { 0 };
                assert_eq!((p.lo, p.hi), (expected, expected));
            }
        }
    }

    #[test]
    fn quadratic_round_trip_accounts_for_fees_and_terminal_balances() {
        let mut market = Market::new(Model::SharedQuadratic, 4, &flows::catalog(4));
        let buy = market
            .execute(Order::new(1, 1_000_000, Side::Buy), FEE_BPS)
            .unwrap();
        assert_eq!((buy.gross, buy.fee, buy.cash), (259_375, 519, 259_894));
        assert_eq!(market.settlement(0), (14_259_894, 1_000_000));
        assert_eq!(market.settlement(1), (15_259_894, 0));
        let sell = market
            .execute(Order::new(1, 1_000_000, Side::Sell), FEE_BPS)
            .unwrap();
        assert_eq!((sell.gross, sell.fee, sell.cash), (-259_375, 519, 258_856));
        assert_eq!(market.locked(), (15_001_038, 0));
        assert_eq!(market.fees(), 1_038);
        assert_eq!(market.gross_cash(), 0);
    }

    #[test]
    fn rejection_keeps_balances_inventory_and_cash_unchanged() {
        let mut market = Market::new(Model::SharedQuadratic, 4, &flows::catalog(4));
        market
            .execute(Order::new(1, SHARED_B + 1, Side::Buy), FEE_BPS)
            .unwrap();
        assert_eq!(market.locked(), (40_050_002, 40_000_001));
        let before = market.clone();
        for (order, error) in [
            (
                Order::new(2, 1, Side::Buy),
                Reject::Math(MathError::ZeroQuote),
            ),
            (
                Order::new(1, 1, Side::Sell),
                Reject::Math(MathError::ZeroPayout),
            ),
            (
                Order::new(2, 1, Side::Sell),
                Reject::Math(MathError::LiabilityBound),
            ),
            (
                Order::new(2, 0, Side::Buy),
                Reject::Math(MathError::InvalidAmount),
            ),
            (
                Order::new(1, MAX_QUANTITY + 1, Side::Buy),
                Reject::Math(MathError::InvalidAmount),
            ),
            (
                Order::new(1, MAX_QUANTITY, Side::Buy),
                Reject::Math(MathError::InvalidQuantity),
            ),
            (
                Order::new(15, 1, Side::Buy),
                Reject::Math(MathError::InvalidMask),
            ),
            (
                Order {
                    limit: 0,
                    ..Order::new(1, 100, Side::Buy)
                },
                Reject::InvalidLimit,
            ),
            (
                Order {
                    limit: 1,
                    ..Order::new(1, 100, Side::Buy)
                },
                Reject::Slippage,
            ),
            (
                Order {
                    limit: 100,
                    ..Order::new(1, 100, Side::Sell)
                },
                Reject::Slippage,
            ),
        ] {
            assert_eq!(market.execute(order, FEE_BPS).unwrap_err(), error);
            assert_eq!(market, before);
        }
    }

    #[test]
    fn wrapper_and_full_set_fixture_do_not_double_count_claims() {
        let report = collateral_fixture(4, &flows::catalog(4));
        let a = &report["one_equal_yes_position_per_catalog_mask"];
        assert_eq!(
            a["payout_across_common_winners"],
            json!([4_000_000, 5_000_000, 6_000_000, 3_000_000])
        );
        assert_eq!(
            a["underlying_atoms_in_wrapper_escrows"],
            json!([3_000_000, 4_000_000, 5_000_000, 2_000_000])
        );
        assert_eq!(a["isolated_pair_backing"], 10_000_000);
        assert_eq!(a["shared_maximum_liability"], 6_000_000);
        assert_eq!(
            report["complete_set_conversion"]["shared_collateral_released_at_par"],
            1_000_000
        );
        assert_eq!(
            report["complete_set_conversion"]["isolated_collateral_released_with_yes_legs_only"],
            0
        );
    }

    #[test]
    fn cross_claim_sale_nets_shared_inventory_and_does_not_enter_matched_replay() {
        let catalog = flows::catalog(4);
        let (strikes, prices) = flows::strikes_and_terminal_prices(4);
        let orders = [
            Order::new(1, 1_000_000, Side::Buy),
            Order::new(2, 1_000_000, Side::Buy),
            Order::new(3, 1_000_000, Side::Sell),
        ];
        let raw = Model::ALL
            .map(|model| metrics::run(model, 4, &catalog, &strikes, &prices, &orders, FEE_BPS));
        assert_eq!(raw[0].accepted, [true, true, true]);
        assert_eq!(raw[1].accepted, [true, true, false]);
        assert_eq!(
            raw[0].json["capital"]["end_reserved_liability_within_pools"],
            0
        );
        assert_eq!(
            raw[1].json["capital"]["end_reserved_liability_within_pools"],
            2_000_000
        );
        assert_eq!(raw[1].json["rejection_counts"]["Math(LiabilityBound)"], 1);
        assert_eq!(
            raw[0].json["coherence"]["end"]["atom_sum"]["lo"]["numerator"],
            "160000000"
        );
        assert_eq!(
            raw[1].json["coherence"]["initial"]["violations"]["atom_sum_absolute_error"]["hi"]
                ["numerator"],
            "12000000"
        );
        let (indices, replay) = matched_replay(4, &catalog, &strikes, &prices, &orders, &raw);
        assert_eq!(indices, [0, 1]);
        assert!(replay.iter().all(|run| run.accepted == [true, true]));
    }

    #[test]
    fn jump_final_buy_fills_with_an_interior_first_atom() {
        let n = 4;
        let catalog = flows::catalog(n);
        let flow = flows::flows(1701, n, &catalog)
            .into_iter()
            .find(|flow| flow.name == "jump")
            .unwrap();
        assert_eq!(flow.orders[0].mask, 0b0100);
        let last = flow.orders.last().unwrap();
        assert_eq!(
            (last.side, last.mask, last.amount),
            (Side::Buy, 0b0011, 4_000_000)
        );
        let (strikes, prices) = flows::strikes_and_terminal_prices(n);
        for model in Model::ALL {
            let run = metrics::run(model, n, &catalog, &strikes, &prices, &flow.orders, FEE_BPS);
            assert_eq!(run.accepted, [true; 6], "{}", model.name());
            if model == Model::IndependentQuadratic {
                // Prefix YES prices end at 1, 5/6, 1/2: the largest inversion skips a threshold.
                let half = market::ratio(6_000_000, 12_000_000);
                assert_eq!(
                    run.json["coherence"]["end"]["violations"]
                        ["max_threshold_monotonicity_violation"],
                    json!({ "lo": half, "hi": half })
                );
            }
        }
    }

    #[test]
    fn threshold_flow_has_an_overlapping_pair_when_possible() {
        for n in [2, 4, 8] {
            let catalog = flows::catalog(n);
            for seed in (0..64).chain([1343, 1701, u64::MAX]) {
                let flow = flows::flows(seed, n, &catalog)
                    .into_iter()
                    .find(|flow| flow.name == "threshold_overlap")
                    .unwrap();
                let has_overlap = flow
                    .orders
                    .chunks_exact(2)
                    .any(|pair| pair[0].mask & pair[1].mask != 0);
                assert_eq!(has_overlap, n > 2, "n={n}, seed={seed}");
            }
        }
    }
}
