//! `se-relay` binary entrypoint: thin CLI shell around [`se_relay::server`].

use std::process::ExitCode;

use se_relay::config::{self, CliCommand};
use se_relay::server;

#[tokio::main]
async fn main() -> ExitCode {
    init_tracing();

    match run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("se-relay: {error}");
            ExitCode::FAILURE
        }
    }
}

fn init_tracing() {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("se_relay=info,warn"));
    // Logs go to stderr so stdout stays machine-readable (e.g. the bare SPKI
    // hex printed by `--print-spki`). A pre-installed global subscriber (e.g.
    // in tests) is not an error here.
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .try_init();
}

async fn run() -> Result<(), Box<dyn std::error::Error>> {
    match config::parse_args(std::env::args().skip(1))? {
        CliCommand::Version => {
            println!("se-relay {}", env!("CARGO_PKG_VERSION"));
        }
        CliCommand::Help => {
            print_help();
        }
        CliCommand::PrintSpki { config_path } => {
            let config = config::load_for_print_spki(config_path)?;
            let spki = server::persist_spki(&config)?;
            println!("{spki}");
        }
        CliCommand::Run { config_path } => {
            let config = config::load_for_run(config_path)?;
            let relay = server::start(config).await?;
            tracing::info!(
                addr = %relay.addr,
                quic_port = relay.quic_port,
                spki = %relay.spki_sha256,
                "se-relay ready: hosts register on ALPN se-relay/1, clients dial se-wire/1, TCP falls back on the same port"
            );
            shutdown_signal().await;
            tracing::info!("se-relay shutting down");
            relay.shutdown();
        }
    }
    Ok(())
}

fn print_help() {
    println!(
        "se-relay {}\n\
         \n\
         Standalone single-node relay: QUIC/UDP reverse tunnel + TCP/HTTP fallback on one port.\n\
         \n\
         USAGE:\n    \
         se-relay --config <path>              run the relay until SIGINT/SIGTERM\n    \
         se-relay --print-spki [--config <p>]  print the certificate SPKI SHA-256 and exit\n    \
         se-relay --version                    print the version and exit\n\
         \n\
         OPTIONS:\n    \
         -h, --help          show this help\n    \
         -V, --version       print the version\n        \
         --config <path>     relay configuration JSON\n        \
         --print-spki        print SPKI SHA-256 (loads/generates identity) and exit",
        env!("CARGO_PKG_VERSION")
    );
}

/// Resolve when the process should stop: SIGINT (all platforms) or SIGTERM (Unix).
#[cfg(unix)]
async fn shutdown_signal() {
    use tokio::signal::unix::{signal, SignalKind};

    match signal(SignalKind::terminate()) {
        Ok(mut terminate) => {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = terminate.recv() => {}
            }
        }
        Err(_) => {
            let _ = tokio::signal::ctrl_c().await;
        }
    }
}

#[cfg(not(unix))]
async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
}
