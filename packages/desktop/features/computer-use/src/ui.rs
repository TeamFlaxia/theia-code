//! Settings, consent, preview, and emergency-stop UI for computer use.

use opencode_ui::palette::{Elevate, Pal, kit};
use opencode_ui::style::{UI, UI_MED, UI_SMALL};
use opencode_ui::widgets::{
    self, DialogKind, Fit, button, danger_surface, dialog_card, dialog_window, sized_modal,
};
use rune::{Cx, El, SurfaceFit, TextStyle, Tx, col, el, row, text};
use rune_kit::{ButtonVariant, Switch};

use crate::bridge::BridgeLifecycle;
use crate::machine::{ComputerUsePhase, PanelPhase};
use crate::{CapturedFrame, ComputerUseHost};

const TITLE: TextStyle = TextStyle::new(15.0, 530.0).lh(20.0).tracking(-0.13);

fn phase_label(phase: ComputerUsePhase) -> &'static str {
    match phase {
        ComputerUsePhase::Off => "Off",
        ComputerUsePhase::AwaitingConsent => "Awaiting consent",
        ComputerUsePhase::Idle => "Ready",
        ComputerUsePhase::Capturing => "Capture preview active",
        ComputerUsePhase::EmergencyStopped => "Emergency stop latched",
    }
}

fn phase_description(phase: ComputerUsePhase) -> &'static str {
    match phase {
        ComputerUsePhase::Off => {
            "Computer use is off. Turning it on asks for explicit consent before capture or input can run."
        }
        ComputerUsePhase::AwaitingConsent => {
            "Computer use needs your explicit consent. It captures the primary display and can send \
             mouse and keyboard input through the active platform backend. Grant consent to continue."
        }
        ComputerUsePhase::Idle => {
            "Consent is active. Start the capture preview to verify what computer use can see before \
             any input is sent."
        }
        ComputerUsePhase::Capturing => {
            "Capture is running through the active platform capture backend. Use the emergency stop \
             at any time to halt capture and release all held input."
        }
        ComputerUsePhase::EmergencyStopped => {
            "Emergency stop is latched. Capture and input are halted and held input is released. \
             Reset the stop, then grant consent again before computer use can resume."
        }
    }
}

fn settings_heading<H: ComputerUseHost + 'static>(p: &Pal) -> El {
    row()
        .key("computer-use-heading")
        .w_full()
        .gap(8.0)
        .center_y()
        .child(text("Computer use").font(TITLE).color(p.text).grow(1.0))
        .child(
            opencode_ui::dialog::dialog_close_button(p, "computer-use-close")
                .on_press(|s: &mut H, tx: &mut Tx| crate::close_panel(s, tx)),
        )
}

fn setting_row(p: &Pal, title: &str, description: &str, control: El) -> El {
    row()
        .w_full()
        .gap(16.0)
        .center_y()
        .child(
            col()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(2.0)
                .child(text(title.to_owned()).font(UI_MED).color(p.text))
                .child(text(description.to_owned()).font(UI_SMALL).color(p.muted)),
        )
        .child(control)
}

fn consent_controls<H: ComputerUseHost + 'static>(phase: ComputerUsePhase, p: &Pal) -> Option<El> {
    match phase {
        ComputerUsePhase::AwaitingConsent => {
            let allow = button("Allow capture and input", ButtonVariant::Contrast)
                .on_press(|s: &mut H, tx: &mut Tx| {
                    crate::grant_consent(s, tx);
                })
                .build(&kit(p));
            let decline = button("Decline", ButtonVariant::Ghost)
                .on_press(|s: &mut H, tx: &mut Tx| {
                    crate::decline_consent(s, tx);
                })
                .build(&kit(p));
            Some(
                row()
                    .key("computer-use-consent-actions")
                    .w_full()
                    .gap(8.0)
                    .child(allow)
                    .child(decline),
            )
        }
        ComputerUsePhase::Idle | ComputerUsePhase::Capturing => {
            let revoke = button("Revoke consent", ButtonVariant::Ghost)
                .on_press(|s: &mut H, tx: &mut Tx| {
                    crate::revoke_consent(s, tx);
                })
                .build(&kit(p));
            Some(
                row()
                    .key("computer-use-consent-actions")
                    .w_full()
                    .gap(8.0)
                    .child(revoke),
            )
        }
        ComputerUsePhase::Off | ComputerUsePhase::EmergencyStopped => None,
    }
}

fn preview<H: ComputerUseHost + 'static>(s: &H, p: &Pal) -> Option<El> {
    let state = s.computer_use();
    let pixels = state.preview.as_ref()?;
    let meta = match state.capture_method {
        Some(method) => format!(
            "{}  ·  {} × {}  ·  {} frame{}",
            method.label(),
            state.frame_width,
            state.frame_height,
            state.frames_captured,
            if state.frames_captured == 1 { "" } else { "s" }
        ),
        None => format!("{} × {}", state.frame_width, state.frame_height),
    };
    Some(
        col()
            .key("computer-use-preview-block")
            .w_full()
            .gap(6.0)
            .child(text("Capture preview").font(UI_MED).color(p.text))
            .child(
                el().key("computer-use-preview-frame")
                    .w_full()
                    .h(240.0)
                    .radius(8.0)
                    .fill(p.bg_base)
                    .clip_rounded(8.0)
                    .child(el().w_full().h_full().pixels_fit(pixels, SurfaceFit::Fit)),
            )
            .child(text(meta).font(UI_SMALL).color(p.muted)),
    )
}

fn bridge_block<H: ComputerUseHost + 'static>(s: &H, p: &Pal) -> El {
    let status = match &s.computer_use().bridge {
        BridgeLifecycle::Stopped => {
            "Off — the agent tools are not registered. Grant consent above to start the bridge."
                .to_owned()
        }
        BridgeLifecycle::Running {
            url,
            registered: true,
            ..
        } if !url.is_empty() => {
            format!("Registered with the server as {BRIDGE_NAME} at {url} while consent is active.")
        }
        BridgeLifecycle::Running {
            note: Some(note), ..
        } => note.clone(),
        BridgeLifecycle::Running { url, .. } => {
            format!("Listening at {url}, but not registered with the server.")
        }
    };
    // Same-machine constraint, shown whether or not the bridge is running: the endpoint is a
    // loopback address on this desktop, so only a server on this same machine can ever reach it.
    col()
        .key("computer-use-bridge")
        .w_full()
        .gap(2.0)
        .child(text("Agent bridge (MCP)").font(UI_SMALL).color(p.muted))
        .child(text(status).font(UI_MED).color(p.text).wrap().w_full())
        .child(
            text(
                "Same machine only: the bridge listens on this desktop's loopback address \
                 (127.0.0.1) and is registered only while a server on this machine is connected. \
                 A remote or tunnelled server cannot reach the display or send input. Turning \
                 computer use off, revoking consent, the emergency stop, or closing the window \
                 removes the registration and stops the bridge.",
            )
            .font(UI_SMALL)
            .color(p.warning)
            .wrap()
            .w_full(),
        )
}

const BRIDGE_NAME: &str = crate::BRIDGE_MCP_NAME;

fn settings_card<H: ComputerUseHost + 'static>(s: &H, p: &Pal) -> El {
    let state = s.computer_use();
    let phase = state.phase;
    let enable = Switch::new(phase.is_enabled())
        .web()
        .label("Enable computer use")
        .hide_label()
        .disabled(phase == ComputerUsePhase::EmergencyStopped)
        .on_toggle_tx(|s: &mut H, tx: &mut Tx| {
            crate::toggle_enabled(s, tx);
        })
        .build(&kit(p))
        .key("computer-use-enable-switch");
    let mut body = col()
        .key("computer-use-body")
        .w_full()
        .gap(14.0)
        .child(settings_heading::<H>(p))
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(text("Status").font(UI_SMALL).color(p.muted).grow(1.0))
                .child(text(phase_label(phase)).font(UI_MED).color(p.text)),
        )
        .child(
            text(phase_description(phase))
                .font(UI)
                .color(p.muted)
                .wrap()
                .w_full(),
        )
        .child(setting_row(
            p,
            "Enable computer use",
            if phase == ComputerUsePhase::EmergencyStopped {
                "Reset the emergency stop before enabling again."
            } else {
                "Turning this on only unlocks consent; it does not start capture."
            },
            el().key("computer-use-enable").child(enable),
        ));
    let session = crate::backend::session_report();
    body = body.child(
        col()
            .key("computer-use-session")
            .w_full()
            .gap(2.0)
            .child(text("Desktop session").font(UI_SMALL).color(p.muted))
            .child(
                text(session.label)
                    .font(UI_MED)
                    .color(p.text)
                    .wrap()
                    .w_full(),
            )
            .children(
                session
                    .detail
                    .map(|detail| text(detail).font(UI_SMALL).color(p.warning).wrap().w_full()),
            ),
    );
    body = body.child(bridge_block(s, p));
    if !crate::backend::supported() {
        body = body.child(
            text(
                "Capture and input are only implemented on Windows and Linux (X11 or Wayland \
                  xdg-desktop-portal); other platforms compile the UI and consent controls with \
                  an unavailable backend.",
            )
            .font(UI_SMALL)
            .color(p.warning)
            .wrap()
            .w_full(),
        );
    }
    if let Some(controls) = consent_controls::<H>(phase, p) {
        body = body.child(controls);
    }
    if matches!(phase, ComputerUsePhase::Idle | ComputerUsePhase::Capturing) {
        let (label, event_capture) = if phase == ComputerUsePhase::Capturing {
            ("Stop capture preview", false)
        } else {
            ("Start capture preview", true)
        };
        let capture_button = button(label, ButtonVariant::Neutral)
            .on_press(move |s: &mut H, tx: &mut Tx| {
                if event_capture {
                    crate::start_capture(s, tx);
                } else {
                    crate::stop_capture(s, tx);
                }
            })
            .build(&kit(p));
        body = body.child(
            row()
                .key("computer-use-capture-actions")
                .w_full()
                .gap(8.0)
                .child(capture_button)
                .children(state.last_error.as_ref().map(|error| {
                    text(error.clone())
                        .font(UI_SMALL)
                        .color(p.danger)
                        .truncate()
                })),
        );
    }
    if let Some(preview) = preview(s, p) {
        body = body.child(preview);
    }
    if phase == ComputerUsePhase::EmergencyStopped {
        let reset = button("Reset emergency stop", ButtonVariant::Contrast)
            .on_press(|s: &mut H, tx: &mut Tx| {
                crate::reset_emergency_stop(s, tx);
            })
            .build(&kit(p));
        body = body.child(
            row()
                .key("computer-use-reset-actions")
                .w_full()
                .gap(8.0)
                .child(reset),
        );
    }
    let stop = danger_surface(
        p,
        button("Emergency stop", ButtonVariant::Danger)
            .on_press(|s: &mut H, tx: &mut Tx| {
                crate::emergency_stop(s, tx);
            })
            .build(&kit(p)),
    );
    body = body.child(
        row()
            .key("computer-use-stop-row")
            .w_full()
            .gap(8.0)
            .child(
                text("Stops capture immediately and releases held input.")
                    .font(UI_SMALL)
                    .color(p.muted)
                    .grow(1.0),
            )
            .child(stop),
    );
    dialog_card(p, DialogKind::Form)
        .key("computer-use-dialog")
        .label("Computer use")
        .clip_soft(0.0)
        .padding(20.0)
        .gap(12.0)
        .modal_tx(true, |s: &mut H, tx: &mut Tx| crate::close_panel(s, tx))
        .child(body)
}

pub fn settings_layer<H: ComputerUseHost + 'static>(s: &H, p: &Pal, cx: &Cx<H>) -> Vec<El> {
    if s.computer_use().panel != PanelPhase::Open {
        return Vec::new();
    }
    let win = dialog_window(cx, s.zoom());
    let card = settings_card(s, p);
    sized_modal(
        "computer-use",
        p,
        widgets::DialogSize::XLarge,
        Fit::Content,
        win,
        card,
    )
}

/// Compact always-visible emergency-stop bar while capture is active or the stop is latched.
pub fn stop_layer<H: ComputerUseHost + 'static>(s: &H, p: &Pal) -> Vec<El> {
    let phase = s.computer_use().phase;
    let (message, action_label) = match phase {
        ComputerUsePhase::Capturing => ("Computer use capture is active", "Emergency stop"),
        ComputerUsePhase::EmergencyStopped => ("Computer use is stopped", "Reset stop"),
        _ => return Vec::new(),
    };
    let action = if phase == ComputerUsePhase::EmergencyStopped {
        button(action_label, ButtonVariant::Neutral)
            .on_press(|s: &mut H, tx: &mut Tx| {
                crate::reset_emergency_stop(s, tx);
            })
            .build(&kit(p))
    } else {
        danger_surface(
            p,
            button(action_label, ButtonVariant::Danger)
                .on_press(|s: &mut H, tx: &mut Tx| {
                    crate::emergency_stop(s, tx);
                })
                .build(&kit(p)),
        )
    };
    vec![
        row()
            .key("computer-use-emergency-bar")
            .role("region")
            .label_static(message)
            .pin(Some(16.0), Some(16.0), None, None)
            .gap(10.0)
            .center_y()
            .px(12.0)
            .py(8.0)
            .radius(10.0)
            .fill(p.layer1)
            .elevate(p.overlay)
            .unmirrored()
            .raise()
            .child(text(message).font(UI_MED).color(p.text))
            .child(action),
    ]
}

/// Frame summary shown in the settings card when capture has produced a frame.
pub fn frame_summary(frame: &CapturedFrame) -> String {
    format!(
        "{} × {} via {}",
        frame.width,
        frame.height,
        frame.method.label()
    )
}
