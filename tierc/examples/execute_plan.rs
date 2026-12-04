//! JSON bridge: `cargo run -q --example execute_plan -- plan.json` (or plan on stdin).
//! Prints one JSON line: {"ok":true,"fill":{...}} or {"ok":false,"rejection":{...}}.
use std::io::Read;

fn main() {
    let raw = match std::env::args().nth(1) {
        Some(path) => std::fs::read_to_string(path).expect("read plan"),
        None => { let mut s = String::new(); std::io::stdin().read_to_string(&mut s).unwrap(); s }
    };
    let plan: reins_tierc::Plan = serde_json::from_str(&raw).expect("parse plan");
    let out = match reins_tierc::execute_plan(&plan) {
        Ok((_, fill)) => serde_json::json!({ "ok": true, "fill": fill }),
        Err(rejection) => serde_json::json!({ "ok": false, "rejection": rejection }),
    };
    println!("{out}");
    std::process::exit(if out["ok"] == true { 0 } else { 2 });
}
