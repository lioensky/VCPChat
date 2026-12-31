mod cds;
mod config;
mod host_pipe;
mod http;
mod live_hub;
mod ws_hub;

use std::{io::BufRead, time::Duration};

use anyhow::{Context, Result};
use axum::serve::ListenerExt;
use clap::Parser;
use serde::Serialize;
use tokio::{net::TcpListener, sync::watch};
use tokio_util::sync::CancellationToken;
use tracing_subscriber::{fmt, prelude::*, EnvFilter};

use crate::{
    cds::CdsProxy,
    config::{
        CdsEndpointConfig, Cli, ControlAction, ControlFrame, HubConfig, HUB_PROTOCOL_VERSION,
    },
    host_pipe::HostPipeClient,
    http::{build_router, AppState, OpIdCache, ProfileStore},
    live_hub::LiveHub,
    ws_hub::WsHub,
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReadyHandshake<'a> {
    #[serde(rename = "type")]
    message_type: &'static str,
    protocol_version: u32,
    host: &'a str,
    port: u16,
    pid: u32,
}

#[tokio::main]
async fn main() {
    init_tracing();
    if let Err(error) = run().await {
        tracing::error!(error = ?error, "vcp_mobile_hub terminated with an error");
        std::process::exit(1);
    }
}

fn init_tracing() {
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("vcp_mobile_hub=info,tower_http=warn"));
    tracing_subscriber::registry()
        .with(filter)
        .with(fmt::layer().with_writer(std::io::stderr).compact())
        .init();
}

async fn run() -> Result<()> {
    let cli = Cli::parse();
    let config = HubConfig::from_cli(cli)?;
    let shutdown = CancellationToken::new();

    let (cds_tx, cds_rx) = watch::channel::<Option<CdsEndpointConfig>>(None);
    let ws_hub = WsHub::new(shutdown.clone());
    let live_hub = LiveHub::new(shutdown.clone());
    let host_pipe = HostPipeClient::new_stdout(shutdown.clone());
    let op_id_cache = OpIdCache::default();
    let cds = CdsProxy::new(ws_hub.clone(), live_hub.clone());
    cds.spawn_supervisor(cds_rx, shutdown.clone());

    let app = build_router(
        AppState {
            cds,
            ws_hub,
            live_hub,
            host_pipe: host_pipe.clone(),
            op_id_cache,
            shutdown: shutdown.clone(),
            bulk_zstd_level: config.bulk_zstd_level,
            auth_token: config.auth_token.clone(),
            profile_store: ProfileStore::new(config.profile_dir.clone()),
        },
        config.auth_token.clone(),
    );

    let listener = TcpListener::bind((config.bind_ip, config.port))
        .await
        .with_context(|| format!("failed to bind {}:{}", config.bind_ip, config.port))?;
    let local_addr = listener.local_addr()?;
    let listener = listener.tap_io(|tcp_stream| {
        let _ = tcp_stream.set_nodelay(true);
    });

    // Dedicated OS thread for stdin NDJSON control loop (cds_state, host_result, shutdown)
    // plus immediate Windows orphan guard on EOF.
    spawn_stdin_control_thread(cds_tx, host_pipe.clone(), shutdown.clone());

    // Graceful shutdown on Ctrl+C / SIGINT.
    let signal_shutdown = shutdown.clone();
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            tracing::info!("received interrupt signal; shutting down");
            signal_shutdown.cancel();
        }
    });

    // Emit the one-time ready handshake line under the same stdout lock used by host_call.
    let host_str = local_addr.ip().to_string();
    let handshake = ReadyHandshake {
        message_type: "ready",
        protocol_version: HUB_PROTOCOL_VERSION,
        host: &host_str,
        port: local_addr.port(),
        pid: std::process::id(),
    };
    host_pipe.emit_ready(&handshake).await?;

    tracing::info!(
        address = %local_addr,
        protocol_version = HUB_PROTOCOL_VERSION,
        "vcp_mobile_hub listening"
    );

    let serve_shutdown = shutdown.clone();
    let server = axum::serve(listener, app).with_graceful_shutdown(async move {
        serve_shutdown.cancelled().await;
    });

    tokio::select! {
        res = async { server.await } => {
            res.context("HTTP server error")?;
        }
        () = async {
            shutdown.cancelled().await;
            tokio::time::sleep(Duration::from_secs(2)).await;
        } => {
            tracing::warn!("graceful shutdown deadline elapsed; forcing clean process exit");
        }
    }

    tracing::info!("vcp_mobile_hub exited cleanly");
    Ok(())
}

fn spawn_stdin_control_thread(
    cds_tx: watch::Sender<Option<CdsEndpointConfig>>,
    host_pipe: HostPipeClient,
    shutdown: CancellationToken,
) {
    std::thread::Builder::new()
        .name("hub-stdin-control".to_string())
        .spawn(move || {
            let stdin = std::io::stdin();
            let mut lock = stdin.lock();
            let mut line = String::new();
            loop {
                line.clear();
                match lock.read_line(&mut line) {
                    Ok(0) => {
                        tracing::info!("stdin closed (EOF); triggering immediate shutdown");
                        host_pipe.cancel_all();
                        shutdown.cancel();
                        break;
                    }
                    Ok(_) => {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        match serde_json::from_str::<ControlFrame>(trimmed) {
                            Ok(frame) => match frame.into_action() {
                                Ok(ControlAction::Shutdown) => {
                                    tracing::info!("received stdin shutdown frame");
                                    host_pipe.cancel_all();
                                    shutdown.cancel();
                                    break;
                                }
                                Ok(ControlAction::CdsUpdate(update)) => {
                                    if cds_tx.send(update).is_err() {
                                        break;
                                    }
                                }
                                Ok(ControlAction::HostResult(result)) => {
                                    host_pipe.resolve(result);
                                }
                                Err(error) => {
                                    tracing::warn!(error = %error, "ignoring invalid stdin control frame");
                                }
                            },
                            Err(error) => {
                                tracing::warn!(error = %error, "ignoring malformed stdin control JSON");
                            }
                        }
                    }
                    Err(error) => {
                        tracing::info!(error = %error, "stdin read ended; triggering shutdown");
                        host_pipe.cancel_all();
                        shutdown.cancel();
                        break;
                    }
                }
            }
        })
        .expect("failed to spawn stdin control thread");
}
