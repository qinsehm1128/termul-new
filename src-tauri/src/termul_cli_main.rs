//! Thin `--json` CLI entry point for self-driving agent & shell workflows.
//!
//! Built explicitly via `cargo build --bin termul --features termul-cli` so the
//! default Tauri desktop bundle stays lean.

use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let backend = se_manager_lib::cli::LocalCliBackend::default();
    match se_manager_lib::cli::parse_args(&args) {
        Ok(invocation) => {
            let json_mode = invocation.global.json;
            let output = se_manager_lib::cli::dispatch(&invocation, &backend);
            println!("{}", output.format(json_mode));
            ExitCode::from(output.exit_code() as u8)
        }
        Err(err) => {
            match serde_json::to_string_pretty(&err) {
                Ok(json) => eprintln!("{json}"),
                Err(e) => eprintln!("{{\"ok\":false,\"error\":\"{e}\"}}"),
            }
            ExitCode::from(2)
        }
    }
}
