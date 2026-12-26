//! Explicit lifecycle and panel state machines for computer use.
//!
//! Consent, capture, and the emergency-stop latch are represented only by the phase variants
//! that are legal for that state. Effects are returned for the host to apply instead of being
//! performed inside the transitions.

/// Lifecycle phase of computer use.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ComputerUsePhase {
    /// Computer use is turned off.
    #[default]
    Off,
    /// The user turned computer use on and must explicitly grant consent before capture or input.
    AwaitingConsent,
    /// Enabled and consented; capture and input may start on request.
    Idle,
    /// Screen capture preview is running.
    Capturing,
    /// Emergency stop is latched. Capture and input are halted until the user resets and grants
    /// consent again.
    EmergencyStopped,
}

impl ComputerUsePhase {
    /// Whether the feature is on (including when waiting for consent or latched stopped).
    pub const fn is_enabled(self) -> bool {
        !matches!(self, Self::Off)
    }

    /// Whether capture and input are permitted.
    pub const fn can_use_input(self) -> bool {
        matches!(self, Self::Idle | Self::Capturing)
    }
}

/// Inputs that advance [`ComputerUsePhase`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ComputerUseEvent {
    Enable,
    Disable,
    GrantConsent,
    DeclineConsent,
    RevokeConsent,
    StartCapture,
    StopCapture,
    CaptureFailed(String),
    EmergencyStop,
    ResetEmergencyStop,
}

/// User feedback requested by a transition.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ComputerUseNotice {
    Enabled,
    Disabled,
    ConsentGranted,
    ConsentDeclined,
    ConsentRevoked,
    CaptureStarted,
    CaptureStopped,
    EmergencyStopped,
    StopAlreadyLatched,
    StopReset,
    ResetRequiresConsent,
    CaptureFailed(String),
}

/// Effects returned by [`step`] for the caller to apply.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ComputerUseEffect {
    Persist,
    StartCapture,
    StopCapture,
    ReleaseInput,
    Notice(ComputerUseNotice),
    Refresh,
}

fn stop_capture_effects(notice: ComputerUseNotice) -> Vec<ComputerUseEffect> {
    vec![
        ComputerUseEffect::StopCapture,
        ComputerUseEffect::ReleaseInput,
        ComputerUseEffect::Persist,
        ComputerUseEffect::Notice(notice),
        ComputerUseEffect::Refresh,
    ]
}

/// Advances [`ComputerUsePhase`] by one event and returns the effects for the host to apply.
pub fn step(phase: &mut ComputerUsePhase, event: ComputerUseEvent) -> Vec<ComputerUseEffect> {
    use ComputerUseEffect as Effect;
    use ComputerUseEvent as Event;
    use ComputerUseNotice as Notice;

    match (*phase, event) {
        (ComputerUsePhase::Off, Event::Enable) => {
            *phase = ComputerUsePhase::AwaitingConsent;
            vec![
                Effect::Persist,
                Effect::Notice(Notice::Enabled),
                Effect::Refresh,
            ]
        }
        (ComputerUsePhase::EmergencyStopped, Event::Enable) => {
            vec![
                Effect::Notice(Notice::ResetRequiresConsent),
                Effect::Refresh,
            ]
        }
        (ComputerUsePhase::AwaitingConsent | ComputerUsePhase::Idle, Event::Disable) => {
            *phase = ComputerUsePhase::Off;
            vec![
                Effect::Persist,
                Effect::Notice(Notice::Disabled),
                Effect::Refresh,
            ]
        }
        (ComputerUsePhase::Capturing, Event::Disable) => {
            *phase = ComputerUsePhase::Off;
            stop_capture_effects(Notice::Disabled)
        }
        (ComputerUsePhase::AwaitingConsent, Event::GrantConsent) => {
            *phase = ComputerUsePhase::Idle;
            vec![
                Effect::Persist,
                Effect::Notice(Notice::ConsentGranted),
                Effect::Refresh,
            ]
        }
        (ComputerUsePhase::AwaitingConsent, Event::DeclineConsent) => {
            *phase = ComputerUsePhase::Off;
            vec![
                Effect::Persist,
                Effect::Notice(Notice::ConsentDeclined),
                Effect::Refresh,
            ]
        }
        (ComputerUsePhase::Idle, Event::RevokeConsent) => {
            *phase = ComputerUsePhase::Off;
            vec![
                Effect::Persist,
                Effect::Notice(Notice::ConsentRevoked),
                Effect::Refresh,
            ]
        }
        (ComputerUsePhase::Capturing, Event::RevokeConsent) => {
            *phase = ComputerUsePhase::Off;
            stop_capture_effects(Notice::ConsentRevoked)
        }
        (ComputerUsePhase::Idle, Event::StartCapture) => {
            *phase = ComputerUsePhase::Capturing;
            vec![
                Effect::StartCapture,
                Effect::Notice(Notice::CaptureStarted),
                Effect::Refresh,
            ]
        }
        (ComputerUsePhase::Capturing, Event::StopCapture) => {
            *phase = ComputerUsePhase::Idle;
            vec![
                Effect::StopCapture,
                Effect::ReleaseInput,
                Effect::Notice(Notice::CaptureStopped),
                Effect::Refresh,
            ]
        }
        (ComputerUsePhase::Capturing, Event::CaptureFailed(message)) => {
            *phase = ComputerUsePhase::Idle;
            vec![
                Effect::StopCapture,
                Effect::ReleaseInput,
                Effect::Notice(Notice::CaptureFailed(message)),
                Effect::Refresh,
            ]
        }
        (ComputerUsePhase::EmergencyStopped, Event::EmergencyStop) => {
            vec![Effect::Notice(Notice::StopAlreadyLatched), Effect::Refresh]
        }
        (_, Event::EmergencyStop) => {
            *phase = ComputerUsePhase::EmergencyStopped;
            vec![
                Effect::StopCapture,
                Effect::ReleaseInput,
                Effect::Persist,
                Effect::Notice(Notice::EmergencyStopped),
                Effect::Refresh,
            ]
        }
        (ComputerUsePhase::EmergencyStopped, Event::ResetEmergencyStop) => {
            *phase = ComputerUsePhase::AwaitingConsent;
            vec![
                Effect::Persist,
                Effect::Notice(Notice::StopReset),
                Effect::Refresh,
            ]
        }
        (_, _) => Vec::new(),
    }
}

/// Visibility of the computer-use settings panel.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum PanelPhase {
    #[default]
    Closed,
    Open,
}

/// Inputs that advance [`PanelPhase`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PanelEvent {
    Open,
    Close,
}

/// Effects returned by [`step_panel`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PanelEffect {
    Opened,
    Closed,
}

/// Advances [`PanelPhase`] by one event and returns the overlay-stack effect to apply.
pub fn step_panel(panel: &mut PanelPhase, event: PanelEvent) -> Option<PanelEffect> {
    match (*panel, event) {
        (PanelPhase::Closed, PanelEvent::Open) => {
            *panel = PanelPhase::Open;
            Some(PanelEffect::Opened)
        }
        (PanelPhase::Open, PanelEvent::Close) => {
            *panel = PanelPhase::Closed;
            Some(PanelEffect::Closed)
        }
        _ => None,
    }
}
