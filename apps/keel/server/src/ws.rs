//! `GET /api/v1/ws` (spec 055 T026, contracts/protocol.md "Transport").
//!
//! The upgrade is refused (403 `{"error":"origin"}`) unless `Origin` is Keel's own; a request
//! that is not an upgrade gets 426. After the upgrade the first frame must be a `Hello` within
//! [`HELLO_TIMEOUT`]:
//!
//! - no session, a timeout, or a first frame that is not a `Hello`: close `4401`;
//! - a `protocol_version` other than [`PROTOCOL_VERSION`]: close `4400`;
//! - a `csrf_token` that does not match the session: close `4403`.
//!
//! Then every command touches the session and re-reads the caller from the database, so a
//! changed `authz_epoch`, a disabled user or an expired session ends the socket at the next
//! command with a `Revoked` push and close `4401`. The socket does not wait for a command to
//! notice: an ended session, or an epoch change announced through
//! [`crate::serve::AppState::epoch_changed`], is checked straight away. Binary frames close
//! `1003`; a message over [`MAX_MESSAGE_BYTES`] ends the socket.

use std::collections::HashMap;
use std::time::Duration;

use axum::extract::State;
use axum::extract::ws::rejection::WebSocketUpgradeRejection;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use keel_protocol::{Cmd, CmdEnvelope, Event, EventEnvelope, Hello, PROTOCOL_VERSION};
use tokio::sync::broadcast::error::RecvError;
use web_auth::session::{EndReason, Session};

use crate::dispatch::{self, Channel, Request};
use crate::identity::{self, Caller};
use crate::preview::Scope;
use crate::serve::{AppState, error};
use keel_core::WorkspaceId;
use keel_core::authz::Capability;

pub const CLOSE_GOING_AWAY: u16 = 1001;
pub const CLOSE_UNSUPPORTED: u16 = 1003;
pub const CLOSE_PROTOCOL: u16 = 4400;
pub const CLOSE_SIGNED_OUT: u16 = 4401;
pub const CLOSE_CSRF: u16 = 4403;
/// How long the client has to send its `Hello`.
pub const HELLO_TIMEOUT: Duration = Duration::from_secs(10);
/// The largest client message.
pub const MAX_MESSAGE_BYTES: usize = 64 * 1024;
/// How long a closing socket waits for the client's close frame.
const CLOSE_GRACE: Duration = Duration::from_secs(1);

pub async fn upgrade(
    State(app): State<AppState>,
    headers: HeaderMap,
    ws: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Response {
    let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());
    if !web_auth::csrf::origin_allowed(&app.origin, origin) {
        return error(StatusCode::FORBIDDEN, "origin");
    }
    let Ok(ws) = ws else {
        return error(StatusCode::UPGRADE_REQUIRED, "websocket_required");
    };
    let session = app.auth.session(&headers);
    ws.max_message_size(MAX_MESSAGE_BYTES)
        .max_frame_size(MAX_MESSAGE_BYTES)
        .on_upgrade(move |socket| run(app, session, socket))
        .into_response()
}

/// Sends the close frame, then waits briefly for the client's, so it is read before the
/// connection drops.
async fn close(mut socket: WebSocket, code: u16, reason: &'static str) {
    let sent = socket
        .send(Message::Close(Some(CloseFrame {
            code,
            reason: reason.into(),
        })))
        .await;
    if sent.is_ok() {
        let _ = tokio::time::timeout(CLOSE_GRACE, async {
            while let Some(Ok(m)) = socket.recv().await {
                if matches!(m, Message::Close(_)) {
                    break;
                }
            }
        })
        .await;
    }
}

async fn send(socket: &mut WebSocket, env: &EventEnvelope) -> bool {
    let Ok(text) = serde_json::to_string(env) else {
        return false;
    };
    socket.send(Message::Text(text.into())).await.is_ok()
}

/// `Revoked`, then close `4401`, and the session ends everywhere.
async fn revoke(app: &AppState, session: &str, mut socket: WebSocket) {
    app.auth.sessions.end(session, EndReason::Revoked);
    app.previews.forget_session(session);
    let _ = send(&mut socket, &EventEnvelope::push(Event::Revoked)).await;
    close(socket, CLOSE_SIGNED_OUT, "revoked").await;
}

/// What re-reading the caller found.
enum Check {
    Valid(Box<Caller>),
    Gone,
    Unavailable,
}

async fn check(app: &AppState, session: &str) -> Check {
    if app.auth.sessions.touch(session).is_none() {
        return Check::Gone;
    }
    match identity::load_session(&app.db, session, app.clock.now()).await {
        Ok(Some(mut c)) => {
            c.system_workspace = app.system_workspace().map(WorkspaceId);
            Check::Valid(Box::new(c))
        }
        Ok(None) => Check::Gone,
        Err(e) => {
            tracing::error!(error = %e, "session lookup failed");
            Check::Unavailable
        }
    }
}

/// Whether this caller may hear of a change with this scope.
fn hears(c: &Caller, scope: Scope) -> bool {
    match scope {
        Scope::Workspace(w) => {
            let subject = crate::bindings::subject(c);
            keel_core::authz::require(&subject, Capability::View, WorkspaceId(w), &[]).is_ok()
        }
        Scope::Instance => true,
        Scope::User(id) => c.user.id == id,
    }
}

async fn run(app: AppState, session: Option<Session>, mut socket: WebSocket) {
    let Some(session) = session else {
        return close(socket, CLOSE_SIGNED_OUT, "signed_out").await;
    };
    // Subscribed before the Hello, so an end that races it is not missed.
    let mut ended = app.auth.sessions.subscribe_ended();
    let mut epochs = app.revocations.subscribe();
    let mut pushed = app.repos.events.subscribe();
    let mut changes = app.changes.subscribe();
    // Run output (US2): subscribed before any `SubscribeRun`, so nothing between the history a
    // subscription replays and the live stream is lost. `subs` holds, per run, the last seq sent.
    let mut live = app.runs.live();
    let mut subs: HashMap<uuid::Uuid, u64> = HashMap::new();
    // The update status (spec 061 R5): owners and admins get each change, shaped by role.
    let mut status = app.updates.status.subscribe();
    let mut status_open = true;

    let first = tokio::time::timeout(HELLO_TIMEOUT, socket.recv()).await;
    let Ok(Some(Ok(Message::Text(text)))) = first else {
        return close(socket, CLOSE_SIGNED_OUT, "hello").await;
    };
    let Ok(hello) = serde_json::from_str::<Hello>(&text) else {
        return close(socket, CLOSE_SIGNED_OUT, "hello").await;
    };
    if hello.protocol_version != PROTOCOL_VERSION {
        return close(socket, CLOSE_PROTOCOL, "protocol_version").await;
    }
    if !web_auth::csrf::csrf_token_valid(&session.csrf, Some(hello.csrf_token.as_str())) {
        return close(socket, CLOSE_CSRF, "csrf").await;
    }
    let user = match check(&app, &session.id).await {
        Check::Valid(c) => c.user.id,
        Check::Gone => return revoke(&app, &session.id, socket).await,
        Check::Unavailable => return close(socket, CLOSE_GOING_AWAY, "unavailable").await,
    };

    loop {
        tokio::select! {
            m = socket.recv() => match m {
                Some(Ok(Message::Text(text))) => {
                    let caller = match check(&app, &session.id).await {
                        Check::Valid(c) => c,
                        Check::Gone => return revoke(&app, &session.id, socket).await,
                        Check::Unavailable => {
                            let env = EventEnvelope::push(Event::op_error(
                                "unavailable",
                                "Keel cannot reach its database. Try again.",
                            ));
                            if !send(&mut socket, &env).await {
                                return;
                            }
                            continue;
                        }
                    };
                    let Ok(env) = serde_json::from_str::<CmdEnvelope>(&text) else {
                        let env = EventEnvelope::push(Event::op_error(
                            "bad_request",
                            "That message is not a command.",
                        ));
                        if !send(&mut socket, &env).await {
                            return;
                        }
                        continue;
                    };
                    if let Cmd::UnsubscribeRun { run } = &env.cmd {
                        subs.remove(run);
                    }
                    let req = Request {
                        caller: &caller,
                        session: Some(&session.id),
                        channel: Channel::Socket,
                    };
                    for out in dispatch::dispatch(&app, &req, env).await {
                        match &out.event {
                            Event::RunSubscribed { run, seq } => {
                                subs.insert(*run, *seq);
                            }
                            Event::RunEvent { run, seq, .. } | Event::RunLog { run, seq, .. } => {
                                if let Some(last) = subs.get_mut(run) {
                                    *last = (*last).max(*seq);
                                }
                            }
                            _ => {}
                        }
                        if !send(&mut socket, &out).await {
                            return;
                        }
                    }
                }
                Some(Ok(Message::Binary(_))) => {
                    return close(socket, CLOSE_UNSUPPORTED, "binary").await;
                }
                Some(Ok(Message::Close(_)) | Err(_)) | None => return,
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
            },
            e = ended.recv() => match e {
                Ok(e) if e.id == session.id => {
                    let _ = send(&mut socket, &EventEnvelope::push(Event::Revoked)).await;
                    return close(socket, CLOSE_SIGNED_OUT, "revoked").await;
                }
                Ok(_) => {}
                Err(RecvError::Lagged(_)) => {
                    if app.auth.sessions.peek(&session.id).is_none() {
                        return revoke(&app, &session.id, socket).await;
                    }
                }
                Err(RecvError::Closed) => {
                    return close(socket, CLOSE_GOING_AWAY, "shutting_down").await;
                }
            },
            u = epochs.recv() => match u {
                Ok(u) if u != user => {}
                Ok(_) | Err(RecvError::Lagged(_)) => {
                    if matches!(check(&app, &session.id).await, Check::Gone) {
                        return revoke(&app, &session.id, socket).await;
                    }
                }
                Err(RecvError::Closed) => {
                    return close(socket, CLOSE_GOING_AWAY, "shutting_down").await;
                }
            },
            // Bindings and receivers (US1): pushed to callers who may view the workspace,
            // checked against the session as it is now.
            p = pushed.recv() => match p {
                Ok((workspace, event)) => match check(&app, &session.id).await {
                    Check::Valid(c) => {
                        let subject = crate::bindings::subject(&c);
                        if keel_core::authz::require(&subject, Capability::View, workspace, &[])
                            .is_ok()
                            && !send(&mut socket, &EventEnvelope::push(event)).await
                        {
                            return;
                        }
                    }
                    Check::Gone => return revoke(&app, &session.id, socket).await,
                    Check::Unavailable => {}
                },
                // Missed pushes: the page re-reads on its next command.
                Err(RecvError::Lagged(_) | RecvError::Closed) => {}
            },
            // A confirmed change: to the sessions its scope allows, checked as they are now.
            ch = changes.recv() => match ch {
                Ok((scope, event)) => match check(&app, &session.id).await {
                    Check::Valid(c) => {
                        if hears(&c, scope) && !send(&mut socket, &EventEnvelope::push(event)).await {
                            return;
                        }
                    }
                    Check::Gone => return revoke(&app, &session.id, socket).await,
                    Check::Unavailable => {}
                },
                // Missed changes: the page re-reads on its next command.
                Err(RecvError::Lagged(_) | RecvError::Closed) => {}
            },
            // The update status (spec 061 R5), shaped by the caller's role as it is now: owners
            // get `UpdateStatus`, admins `UpdateStatusLine`, users nothing.
            c = status.changed(), if status_open => match c {
                Ok(()) => match check(&app, &session.id).await {
                    Check::Valid(c) => {
                        if let Some(event) = crate::updates::commands::pushed(&app, &c).await
                            && !send(&mut socket, &EventEnvelope::push(event)).await
                        {
                            return;
                        }
                    }
                    Check::Gone => return revoke(&app, &session.id, socket).await,
                    Check::Unavailable => {}
                },
                Err(_) => status_open = false,
            },
            // Run output (US2), for the runs this socket subscribed to. View was checked when it
            // subscribed.
            l = live.recv() => match l {
                Ok((run, event)) => {
                    let seq = match &event {
                        Event::RunEvent { seq, .. } | Event::RunLog { seq, .. } => *seq,
                        _ => continue,
                    };
                    let Some(last) = subs.get_mut(&run) else { continue };
                    if seq <= *last {
                        continue;
                    }
                    *last = seq;
                    if !send(&mut socket, &EventEnvelope::push(event)).await {
                        return;
                    }
                }
                // Missed output: replay each subscription from the database, which holds a
                // gap-free prefix of everything broadcast.
                Err(RecvError::Lagged(_)) => {
                    let runs: Vec<(uuid::Uuid, u64)> = subs.iter().map(|(r, s)| (*r, *s)).collect();
                    for (run, after) in runs {
                        let Ok(events) = crate::queue::history(&app, run, after).await else {
                            continue;
                        };
                        for event in events {
                            if let Event::RunEvent { seq, .. } | Event::RunLog { seq, .. } = &event
                                && let Some(last) = subs.get_mut(&run)
                            {
                                *last = (*last).max(*seq);
                            }
                            if !send(&mut socket, &EventEnvelope::push(event)).await {
                                return;
                            }
                        }
                    }
                }
                Err(RecvError::Closed) => {}
            },
        }
    }
}
