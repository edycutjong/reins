//! Run: PHOENIX_MAINNET_BPF_PROGRAMS=1 RISE_SDK_LOCALNET_REQUIRE_PROGRAMS=1 cargo test -- --nocapture --test-threads=1
use reins_tierc::{Plan, execute_plan, read_back};

fn plan(path: &str) -> Plan {
    let p = format!("{}/plans/{path}", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

#[test]
fn cleared_isolated_long_fills_and_reads_back() {
    let t0 = std::time::Instant::now();
    let p = plan("sol-long-isolated.json");
    let (_s, f) = execute_plan(&p).unwrap_or_else(|r| panic!("rejected: {r:?}"));
    println!("FILL {} ({} ms)", serde_json::to_string(&f).unwrap(), t0.elapsed().as_millis());
    assert_eq!(f.base_lots, f.planned_base_lots as i64);
    assert!((f.entry_usd - p.mark_price_usd).abs() <= p.mark_price_usd * p.max_slippage_bps / 1e4);
    assert!(f.liquidation_price_usd > 0.0 && f.liquidation_price_usd < f.entry_usd);
    assert!(!f.is_liquidatable);
}

#[test]
fn cross_short_fills_and_reads_back() {
    let mut p = plan("sol-long-isolated.json");
    p.side = "ask".into();
    p.margin_mode = "cross".into();
    let (_s, f) = execute_plan(&p).unwrap_or_else(|r| panic!("rejected: {r:?}"));
    println!("FILL {}", serde_json::to_string(&f).unwrap());
    assert_eq!(f.base_lots, -(f.planned_base_lots as i64));
    assert!(f.liquidation_price_usd > f.entry_usd);
}

#[test]
fn over_leveraged_plan_is_rejected_by_phoenix() {
    let mut p = plan("sol-long-isolated.json");
    p.notional_usd = 5_000.0; // 100x on $50
    let r = execute_plan(&p).err().expect("Phoenix should reject 100x");
    println!("REJECT {}", serde_json::to_string(&r).unwrap());
    assert_eq!(r.stage, "phoenix");
}

#[test]
fn mark_through_liquidation_price_flags_account() {
    let p = plan("sol-long-isolated.json");
    let (mut s, f) = execute_plan(&p).unwrap();
    let below = (f.liquidation_price_usd - 0.5 * 1.0).max(0.01);
    s.ctx.set_mark_price(&p.symbol, below).expect("move mark");
    let after = read_back(&mut s);
    println!("AFTER_MARK_MOVE {}", serde_json::to_string(&after).unwrap());
    assert!(after.is_liquidatable, "Hawkeye must flag the account below its liquidation price");
}
