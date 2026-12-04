//! Tier C executor: run a Reins-cleared order plan against the real Phoenix
//! programs (mainnet bytecode of Eternal, Ember, Hawkeye, Flight, Flicker)
//! inside LiteSVM and read the result back through Hawkeye.

use phoenix_rise_ix::admin::MarketConfig;
use phoenix_rise_ix::hawkeye::{
    HawkeyeReturnData, HawkeyeTraderViewAccounts, create_hawkeye_view_liquidation_price_ix,
    decode_hawkeye_return_data,
};
use phoenix_rise_ix::types::Side;
pub use phoenix_rise_litesvm_test::SdkLocalnetContext;
use phoenix_rise_litesvm_test::{
    FixtureActor, FixturePrice, OrderOptions, OrderSize, find_sdk_localnet_program_paths,
    parse_pubkey,
};
use serde::{Deserialize, Serialize};

const QUOTE_LOTS_PER_USD: f64 = 1_000_000.0;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub symbol: String,
    pub side: String,
    pub notional_usd: f64,
    pub collateral_usd: f64,
    pub mark_price_usd: f64,
    pub max_slippage_bps: f64,
    #[serde(default = "isolated")]
    pub margin_mode: String,
}
fn isolated() -> String { "isolated".into() }

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Fill {
    pub symbol: String, pub margin_mode: String, pub trader: String, pub order_signature: String,
    pub order_compute_units: u64, pub planned_base_lots: u64, pub base_lots: i64, pub size_base: f64,
    pub entry_usd: f64, pub mark_usd: f64, pub position_value_usd: f64, pub collateral_usd: f64,
    pub initial_margin_usd: f64, pub maintenance_margin_usd: f64, pub liquidation_status: u8,
    pub liquidation_price_usd: f64, pub is_liquidatable: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rejection { pub stage: String, pub error_name: Option<String>, pub error_code: Option<u32>, pub detail: String }

pub struct Session { pub ctx: SdkLocalnetContext, pub agent: FixtureActor, pub plan: Plan }

pub fn side_of(plan: &Plan) -> Side { if matches!(plan.side.as_str(), "bid" | "long" | "buy") { Side::Bid } else { Side::Ask } }

/// Build a fresh exchange (SOL at the plan's mark), fund the agent, place the IOC order.
pub fn execute_plan(plan: &Plan) -> Result<(Session, Fill), Rejection> {
    let rej = |stage: &str, d: String| Rejection { stage: stage.into(), error_name: None, error_code: None, detail: d };
    let paths = find_sdk_localnet_program_paths()
        .ok_or_else(|| rej("programs", "set PHOENIX_MAINNET_BPF_PROGRAMS=1 or RISE_SDK_LOCALNET_*_SO".into()))?;
    let market = MarketConfig::builder().symbol(&plan.symbol).base_lot_decimals(2)
        .tick_size_in_quote_lots_per_base_lot(10).build().map_err(|e| rej("market", e.to_string()))?;
    let mut ctx = SdkLocalnetContext::builder(paths)
        .market_with_price(market, FixturePrice::from_usd(plan.mark_price_usd))
        .build().map_err(|e| rej("build", e.to_string()))?;
    let parent = ctx.add_actor("reins-agent", (plan.collateral_usd * 1e6).round() as u64)
        .map_err(|e| rej("actor", e.to_string()))?;
    let agent = if plan.margin_mode == "isolated" {
        ctx.open_funded_child(&parent, 1, plan.collateral_usd).map_err(|e| rej("isolated", e.to_string()))?
    } else { parent };
    let mkt = ctx.metadata_unchecked().unwrap().get_market(&plan.symbol).unwrap().clone();
    let lots_per_unit = 10f64.powi(mkt.base_lots_decimals as i32);
    let lots = (plan.notional_usd / plan.mark_price_usd * lots_per_unit).floor() as u64;
    let side = side_of(plan);
    let slip = plan.max_slippage_bps / 10_000.0;
    let limit = plan.mark_price_usd * if side == Side::Bid { 1.0 + slip } else { 1.0 - slip };
    let ix = ctx.market_order_with(&agent, &plan.symbol, side, OrderSize::BaseLots(lots), limit,
        OrderOptions::default().min_base_lots_to_fill(lots)).map_err(|e| rej("build-order", e.to_string()))?;
    let sent = ctx.try_send(vec![ix], &agent).map_err(|e| Rejection {
        stage: "phoenix".into(), error_name: e.error_name().map(str::to_owned), error_code: e.error_code(),
        detail: e.to_string() })?;
    let mut session = Session { ctx, agent, plan: plan.clone() };
    let mut fill = read_back(&mut session);
    fill.planned_base_lots = lots;
    fill.order_signature = sent.metadata.signature.to_string();
    fill.order_compute_units = sent.metadata.compute_units_consumed;
    Ok((session, fill))
}

/// Position + margin + liquidation price, all from the real Hawkeye program.
pub fn read_back(s: &mut Session) -> Fill {
    let (ctx, agent, plan) = (&mut s.ctx, &s.agent, &s.plan);
    let pos = ctx.position(agent, &plan.symbol).expect("hawkeye position");
    let margin = ctx.margin(agent).expect("hawkeye margin");
    let md = ctx.metadata_unchecked().unwrap();
    let mkt = md.get_market(&plan.symbol).unwrap().clone();
    let k = md.keys();
    let pk = |s: &String| parse_pubkey(s).unwrap();
    let accts = HawkeyeTraderViewAccounts {
        phoenix_program_id: pk(&ctx.fixture.programs.phoenix_eternal), global_config: pk(&k.global_config),
        global_trader_index: k.global_trader_index.iter().map(pk).collect(),
        active_trader_buffer: k.active_trader_buffer.iter().map(pk).collect(),
        perp_asset_map: pk(&k.perp_asset_map), trader: pk(&agent.trader_account),
    };
    let res = ctx.try_send(vec![create_hawkeye_view_liquidation_price_ix(accts, mkt.asset_id).into()], agent)
        .expect("hawkeye liquidation view");
    let HawkeyeReturnData::LiquidationPrice(liq) = decode_hawkeye_return_data(&res.metadata.return_data.data)
        .expect("decode") else { panic!("unexpected hawkeye return kind") };
    let lpu = 10f64.powi(mkt.base_lots_decimals as i32);
    let tick_usd = mkt.tick_size as f64 * lpu / QUOTE_LOTS_PER_USD;
    let usd = |q: f64| q / QUOTE_LOTS_PER_USD;
    Fill {
        symbol: plan.symbol.clone(), margin_mode: plan.margin_mode.clone(), trader: agent.trader_account.clone(),
        order_signature: String::new(), order_compute_units: 0, planned_base_lots: 0,
        base_lots: pos.base_lots, size_base: pos.base_lots as f64 / lpu,
        entry_usd: pos.entry_price_quote_lots_per_base_lot as f64 * lpu / QUOTE_LOTS_PER_USD,
        mark_usd: pos.mark_price_ticks as f64 * tick_usd, position_value_usd: usd(pos.position_value_quote_lots as f64),
        collateral_usd: usd(margin.collateral_quote_lots as f64),
        initial_margin_usd: usd(margin.initial_margin_quote_lots as f64),
        maintenance_margin_usd: usd(margin.maintenance_margin_quote_lots as f64),
        liquidation_status: liq.status, liquidation_price_usd: liq.liquidation_price_ticks as f64 * tick_usd,
        is_liquidatable: margin.is_liquidatable != 0,
    }
}
