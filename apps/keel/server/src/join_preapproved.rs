//! Pre-approved join tokens (spec 070 US2/US3, contracts/join.md).

use keel_protocol::{Cmd, Event};

use crate::bindings::op_error;
use crate::dispatch::Request;
use crate::serve::AppState;

/// Routes the spec 070 US2 commands.
pub(crate) async fn handle(_app: &AppState, _req: &Request<'_>, cmd: Cmd) -> Vec<Event> {
    op_error(
        "not_implemented",
        &format!("{} is not available yet.", cmd.name()),
    )
}
