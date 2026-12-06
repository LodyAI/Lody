#![forbid(unsafe_code)]

use lody_wire::{export_contract_fixtures, validate_ts_fixtures};
use serde_json::{Value, json};
use std::io::{self, Read};
use std::process::ExitCode;

fn main() -> ExitCode {
    let mut args = std::env::args().skip(1);
    match args.next().as_deref() {
        Some("export-fixtures") => {
            let fixtures = export_contract_fixtures();
            match serde_json::to_string_pretty(&fixtures) {
                Ok(rendered) => {
                    println!("{rendered}");
                    ExitCode::SUCCESS
                }
                Err(err) => {
                    eprintln!("failed to serialize wire fixtures: {err}");
                    ExitCode::FAILURE
                }
            }
        }
        Some("validate-stdin") => {
            let mut buf = String::new();
            if let Err(err) = io::stdin().read_to_string(&mut buf) {
                eprintln!("failed to read stdin: {err}");
                return ExitCode::FAILURE;
            }
            let parsed: Value = match serde_json::from_str(&buf) {
                Ok(v) => v,
                Err(err) => {
                    eprintln!("invalid JSON on stdin: {err}");
                    return ExitCode::FAILURE;
                }
            };
            match validate_ts_fixtures(&parsed) {
                Ok(validated) => {
                    println!("{}", json!({ "ok": true, "validated": validated }));
                    ExitCode::SUCCESS
                }
                Err(errors) => {
                    eprintln!(
                        "{}",
                        json!({ "ok": false, "errors": errors })
                    );
                    ExitCode::FAILURE
                }
            }
        }
        other => {
            eprintln!(
                "usage: wire-contract <export-fixtures|validate-stdin> (got {:?})",
                other
            );
            ExitCode::FAILURE
        }
    }
}
