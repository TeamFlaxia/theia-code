//! Desktop host adapter for `opencode-feature-computer-use` (`features/computer-use`).
//!
//! Browser (`wasm32`) and macOS builds exclude the feature; other native builds such as Linux
//! compile the state machine and dialogs with the active platform backend.

#![cfg(not(any(target_arch = "wasm32", target_os = "macos")))]

pub use opencode_feature_computer_use::*;

use opencode_kernel::{CommandEntry, Feature, KernelBuilder, OverlayRegistration, Slot};
use serde_json::Value;

use crate::App;

static COMPUTER_USE: Slot<ComputerUseState> = Slot::new();

impl ComputerUseHost for App {
    fn computer_use(&self) -> &ComputerUseState {
        self.kernel.slots.get(&COMPUTER_USE)
    }

    fn computer_use_mut(&mut self) -> &mut ComputerUseState {
        self.kernel.slots.get_mut(&COMPUTER_USE)
    }

    fn read_json(&self, ns: &str, key: &str) -> Option<Value> {
        crate::storage::json(ns, key)
    }

    fn write_json(&mut self, ns: &str, key: &str, value: &Value) {
        crate::storage::set_json(ns, key, value);
    }

    fn bridge_register(&mut self, url: &str, token: &str, directory: Option<&str>) {
        let Some(server) = self.live_server_cloned() else {
            return;
        };
        if !server.is_local() {
            return;
        }
        let path = mcp_path(directory);
        let body = serde_json::json!({
            "config": {
                "type": "remote",
                "url": url,
                "headers": { "Authorization": format!("Bearer {token}") },
                "protocol": "legacy",
            },
        });
        // The existing experimental add route connects the server at once; it runs off the UI
        // thread like the other MCP jobs and its result is read back from `/api/mcp`.
        std::thread::spawn(move || {
            // Registration is fire-and-forget from the UI thread: a failed PUT leaves the
            // bridge loopback-only and unregistered, and the next registration-state
            // change in `sync_bridge` re-attempts it.
            if let Err(_error) = server.call("PUT", &path, Some(body)) {
                // Explicitly handled: no retry here; `sync_bridge` re-attempts on the
                // next registration-state change.
            }
        });
    }

    fn bridge_unregister(&mut self, directory: Option<&str>) {
        let Some(server) = self.live_server_cloned() else {
            return;
        };
        let path = mcp_path(directory);
        std::thread::spawn(move || {
            // A failed DELETE leaves a stale registration pointing at this desktop's
            // loopback endpoint; the bridge listener itself is stopped by the caller, so
            // the stale entry can only fail its own MCP calls.
            if let Err(_error) = server.call("DELETE", &path, None) {
                // Explicitly handled: intentionally ignored for the reason above.
            }
        });
    }

    fn bridge_directory(&self) -> Option<String> {
        self.active_session_id()
            .and_then(|sid| crate::App::session_untracked(self, sid))
            .map(|session| session.directory.as_str().to_owned())
    }

    fn bridge_can_register(&self) -> BridgeRegistration {
        match self.live_server_ref() {
            Some(server) if server.is_local() => BridgeRegistration::Loopback,
            Some(_) => BridgeRegistration::RemoteServer,
            None => BridgeRegistration::NoLiveServer,
        }
    }
}

/// `PUT`/`DELETE /api/experimental/mcp/<name>` for the bridge, scoped to `directory`.
fn mcp_path(directory: Option<&str>) -> String {
    // `BRIDGE_MCP_NAME` is plain ASCII (`computer-use`), so it needs no percent-encoding.
    format!(
        "/api/experimental/mcp/{}{}",
        BRIDGE_MCP_NAME,
        opencode_kit::integration::location_query(directory)
    )
}

/// Kernel feature registration for Computer use.
pub struct ComputerUseFeature;

impl Feature<App> for ComputerUseFeature {
    fn id(&self) -> &'static str {
        "feature.computer-use"
    }

    fn register(&self, builder: &mut KernelBuilder<App>) {
        builder.register_slot(&COMPUTER_USE);
        builder.add_command(
            CommandEntry::<App>::new(
                "computer.use",
                "Computer use settings",
                crate::commands::order::COMPUTER_USE,
                |s, tx| open_panel(s, tx),
            )
            .describe("Open computer use settings, consent, and the capture preview")
            .slash("computer-use")
            .section("general"),
        );
        builder.register_overlay(
            OverlayRegistration::<App>::new(OVERLAY_ID)
                .with_render(crate::overlays::layer::DIALOG, |s, cx| {
                    let p = &crate::palette::pal(s.dark(cx));
                    ui::settings_layer::<App>(s, p, cx)
                })
                .with_dismiss(|s, tx| close_panel(s, tx)),
        );
        builder.register_overlay(
            OverlayRegistration::<App>::new(STOP_OVERLAY_ID)
                .with_render(crate::overlays::layer::TOAST, |s, cx| {
                    let p = &crate::palette::pal(s.dark(cx));
                    ui::stop_layer::<App>(s, p)
                })
                .above("overlay.key_sequence"),
        );
        builder.schedule(
            crate::tick::stage::INGEST_LOCAL,
            "computer-use.poll",
            |s, _, tx| poll(s, tx),
        );
        builder.add_close("computer_use.close", |s| on_close(s));
    }
}
