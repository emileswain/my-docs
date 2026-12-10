//! A tiny loopback HTTP server that lets a plain `http://` link open a file in
//! the app — the "second door" from the architecture doc, and the local stand-in
//! for a cloud launcher page (how Figma/Slack bounce a web link into their
//! desktop app).
//!
//! Terminals make `http://…` links clickable but not custom schemes like
//! `mydocs://`, so this gives a clickable form where the URL path IS the
//! file path:
//!
//!   http://mydocs.localhost:6090/aube_mobile/docs/reference/file.md
//!
//! `mydocs.localhost` resolves to 127.0.0.1 with no configuration (the
//! `*.localhost` TLD is reserved for loopback), so no hosts-file edit is
//! needed. The server binds loopback only. Everything after the host is
//! resolved against the configured projects (same forgiving matching as the
//! clipboard finder — project-prefixed, GitHub `blob/<branch>/…`, or absolute
//! paths all work), then the window is focused, the frontend is told to open
//! the file, and a small confirmation page is returned.

use std::net::SocketAddr;

use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::Html,
    routing::get,
    Router,
};
use tauri::{AppHandle, Emitter, Manager};

/// Fixed loopback port. Links are stable because it never changes.
pub const PORT: u16 = 6090;

/// Spawn the server on the Tauri async runtime. A bind failure (e.g. the port
/// is already in use) is logged and otherwise ignored — the app still runs,
/// only the http-link convenience is unavailable.
pub fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let router = Router::new()
            .route("/", get(|| async { Html(page("my-docs is running.")) }))
            .route("/*path", get(open))
            .with_state(app);

        let addr = SocketAddr::from(([127, 0, 0, 1], PORT));
        match tokio::net::TcpListener::bind(addr).await {
            Ok(listener) => {
                println!("[httpd] open-in-app server on http://mydocs.localhost:{PORT}");
                if let Err(e) = axum::serve(listener, router).await {
                    eprintln!("[httpd] server error: {e}");
                }
            }
            Err(e) => eprintln!("[httpd] could not bind 127.0.0.1:{PORT}: {e}"),
        }
    });
}

async fn open(
    State(app): State<AppHandle>,
    Path(p): Path<String>,
) -> (StatusCode, Html<String>) {
    // Ignore incidental browser requests that aren't document paths.
    if p == "favicon.ico" {
        return (StatusCode::NOT_FOUND, Html(page("Not found.")));
    }
    if p.trim().is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Html(page("Append a path: /&lt;project&gt;/&lt;path/to/file&gt;.")),
        );
    }

    match crate::resolve::best_match(&p) {
        Some(m) => {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.set_focus();
            }
            // The frontend listens for this and navigates to the file.
            let _ = app.emit("open-path", &m);
            (
                StatusCode::OK,
                Html(page(&format!(
                    "Opening <b>{}</b> in my-docs ({} / {}). You can close this tab.",
                    html_escape(&m.rel_path),
                    html_escape(&m.group_title),
                    html_escape(&m.sub_title),
                ))),
            )
        }
        None => (
            StatusCode::NOT_FOUND,
            Html(page(&format!(
                "No project contains <b>{}</b>.",
                html_escape(&p)
            ))),
        ),
    }
}

fn page(body: &str) -> String {
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>my-docs</title></head>\
         <body style=\"font-family:system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;color:#222\">\
         <p>{body}</p></body></html>"
    )
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}
