//! The leading-option list over the composer (for a server command such as `/divide`
//! declaring `arguments.options`): each declared value a row with its description. It lists
//! only once options remain at the caret, so typed instruction text leaves the draft clear.

use rune::{Cx, El};
use session_view::palette::Pal;

use super::SuggestionsHost;
use super::popover::{PopoverRow, PopoverSpec, boundary, popup};

/// The server's description for a `/divide` option, localized where the desktop knows the
/// value; any other command's options keep the description the server sent.
fn option_description(command: &str, value: &str, sent: &str) -> String {
    if command == "divide" {
        match value {
            "--reviewer" => return opencode_i18n::t!("rune.composer.divide.reviewer").to_owned(),
            "--security" => return opencode_i18n::t!("rune.composer.divide.security").to_owned(),
            "--" => return opencode_i18n::t!("rune.composer.divide.terminator").to_owned(),
            _ => {}
        }
    }
    sent.to_owned()
}

/// The option list, at the composer's width and above it; none while nothing is on offer.
pub fn view<H: SuggestionsHost + 'static>(s: &H, p: &Pal, cx: &Cx<H>) -> Option<El> {
    let (command, _) = s.suggest().state.option()?;
    let options = super::option_rows(s);
    if options.is_empty() {
        return None;
    }
    let width = cx
        .layout_with("composer", |r| if r[2].is_finite() && r[2] > 0.0 { r[2].round().to_bits() } else { 0 })
        .map_or(0.0, f32::from_bits);
    let rows = options
        .into_iter()
        .map(|option| PopoverRow {
            id: option.value.clone(),
            key: format!("option-{}", option.value),
            label: option.value.clone(),
            lead: None,
            description: option_description(command, &option.value, &option.description),
            keycaps: Vec::new(),
        })
        .collect();
    let spec = PopoverSpec {
        key: "options",
        label: opencode_i18n::t!("rune.composer.options"),
        empty: opencode_i18n::t!("ui.promptInput.noMatchingItems"),
        width,
        boundary: boundary(cx),
        search: None,
    };
    Some(popup::<H>(p, spec, rows, s.suggest().state.active()))
}
