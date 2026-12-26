//! Prompt stash dialog view: the shared stash as a newest-first list (`dialog-stash.tsx`).
//!
//! Each row shows the prompt's first line truncated, its relative age and, for multi-line
//! prompts, its line count. The row whose delete press is waiting for confirmation is drawn in
//! the destructive state with the confirmation prompt; an empty stash shows its empty state.
//! The footer lists the keyboard hints for moving, selecting, deleting and closing.

use opencode_i18n::t;
use opencode_kernel::AppEnv;
use opencode_ui::dialog::{self as dlg, DialogSize};
use opencode_ui::focus::FocusExt;
use opencode_ui::keycap::{self, Size as KeycapSize, Tone as KeycapTone};
use opencode_ui::palette::Pal;
use opencode_ui::scroller::{Bar, scroller};
use opencode_ui::widgets::{self, Fit, dialog_window, sized_modal};
use rune::{Color, Cx, El, PointerEvent, Spring, TextStyle, Transition, Tx, col, row, text};

use super::{StashEntry, StashEvent, StashHost, StashUi, dispatch};

/// A dialog row (`palette-menu-row` compact): 32 pt tall with 6 pt corners.
const ROW_H: f32 = 32.0;
const ROW_GAP: f32 = 2.0;
const LIST_PAD: f32 = 6.0;
const HEADER_H: f32 = 52.0;
const FOOTER_H: f32 = 44.0;
const DIVIDER_H: f32 = 1.0;

/// Row preview text: 13 on 16 at 440.
const ROW_FONT: TextStyle = TextStyle::new(13.0, 440.0).lh(16.0).tracking(-0.04);
/// Row metadata (relative time, line count): 11 on 16 at 440, tabular figures.
const META: TextStyle = TextStyle::new(11.0, 440.0).lh(16.0).tracking(0.05).features("\"tnum\"");
/// Footer keyboard hint label: 11 on 16 at 440.
const HINT: TextStyle = TextStyle::new(11.0, 440.0).lh(16.0).tracking(0.05);

/// The TUI's line count: each newline opens another line.
fn line_count(entry: &StashEntry) -> usize {
    entry.text().bytes().filter(|&b| b == b'\n').count() + 1
}

/// `getRelativeTime` (`dialog-stash.tsx`): just now, minutes, hours, days, then the local date.
fn relative_time(now_ms: i64, then_ms: i64) -> String {
    let s = (now_ms - then_ms).div_euclid(1_000);
    let m = s.div_euclid(60);
    let h = s.div_euclid(3_600);
    let d = s.div_euclid(86_400);
    match () {
        _ if s < 60 => t!("common.time.justNow").into(),
        _ if m < 60 => t!("common.time.minutesAgo.short", count = m),
        _ if h < 24 => t!("common.time.hoursAgo.short", count = h),
        _ if d < 7 => t!("common.time.daysAgo.short", count = d),
        _ => {
            let (at, today) = (rune::LocalTime::at(then_ms), rune::LocalTime::at(now_ms));
            let style = if at.year == today.year {
                opencode_i18n::date::Style::MonthDay
            } else {
                opencode_i18n::date::Style::MonthDayYear
            };
            opencode_i18n::date::format(style, opencode_ui::style::moment(at))
        }
    }
}

fn close(host: &mut dyn StashHost, tx: &mut Tx) {
    tx.instant();
    dispatch(host, StashEvent::Close);
}

fn hint(p: &Pal, key: &str, keys: Vec<String>, label: &str) -> El {
    row()
        .key(format!("stash-hint-{key}"))
        .gap(6.0)
        .center_y()
        .child(keycap::chord(p, keys, KeycapSize::Sm, KeycapTone::Quiet))
        .child(text(label.to_owned()).font(HINT).color(p.faint))
}

fn entry_row<H: StashHost + 'static>(
    p: &Pal,
    index: usize,
    entry: &StashEntry,
    now_ms: i64,
    active: bool,
    confirming: bool,
) -> El {
    // `getStashPreview` (`dialog-stash.tsx`): first line trimmed and cut at 50 characters.
    let text_preview = super::preview(entry);
    let lines = line_count(entry);
    let time = entry.timestamp_ms().map(|ms| relative_time(now_ms, ms as i64)).unwrap_or_default();
    let label = if confirming {
        t!("rune.stash.confirm", key = t!("common.key.delete"))
    } else {
        text_preview
    };
    let ink = if confirming { p.danger } else { p.text };
    let meta_ink = if confirming { p.danger } else { p.faint };
    let row_fill = if confirming {
        p.v2.danger.bg
    } else if active {
        p.hover
    } else {
        Color::TRANSPARENT
    };
    let meta = row()
        .key("meta")
        .shrink()
        .gap(8.0)
        .center_y()
        .children((lines > 1).then(|| text(t!("rune.stash.lines", count = lines)).key("lines").font(META).color(meta_ink)))
        .children((!time.is_empty()).then(|| text(time).key("time").font(META).color(meta_ink)));
    row()
        .key(format!("stash-entry-{index}"))
        .role("option")
        .label(label.clone())
        .focus_selected(active)
        .w_full()
        .h(ROW_H)
        .px(8.0)
        .gap(8.0)
        .center_y()
        .radius(6.0)
        .fill(row_fill)
        .border(if confirming && p.forced { 1.0 } else { 0.0 }, p.danger_border)
        .transition(Transition::none())
        .motion(Spring::NONE)
        .preserve_focus_on_press(true)
        .child(text(label).key("preview").font(ROW_FONT).color(ink).truncate().grow(1.0).shrink().min_w(0.0))
        .child(meta)
        // A moving pointer takes the highlight row, as the TUI's `onMove` does.
        .on_pointer_move_local(move |s: &mut H, _: PointerEvent, tx: &mut Tx| {
            if s.stash_ui().dialog.active() != Some(index) {
                tx.instant();
                dispatch(s, StashEvent::Move(index));
            }
        })
        .on_press(move |s: &mut H, tx: &mut Tx| {
            tx.instant();
            dispatch(s, StashEvent::Select(index));
        })
}

/// Renders the open stash dialog over the window, an empty layer while closed.
pub fn view<H: StashHost + AppEnv + 'static>(s: &H, p: &Pal, cx: &Cx<H>) -> Vec<El> {
    let ui: &StashUi = s.stash_ui();
    if !ui.is_open() {
        return Vec::new();
    }
    let title = t!("rune.stash.title");
    let now_ms = s.now_minute_ms();
    let active = ui.dialog.active();
    let confirming = ui.dialog.confirming();
    let empty = ui.entries.is_empty();
    let rows: Vec<El> = ui
        .entries
        .iter()
        .enumerate()
        .map(|(index, entry)| {
            entry_row::<H>(
                p,
                index,
                entry,
                now_ms,
                active == Some(index),
                confirming == Some(index),
            )
        })
        .collect();

    let close_btn = dlg::dialog_close_button(p, "stash-close")
        .help(t!("common.close"))
        .help_keys([t!("common.key.esc")])
        .focus_default(p)
        .on_press(|s: &mut H, tx: &mut Tx| close(s, tx));
    let header = row()
        .key("stash-header")
        .w_full()
        .h(HEADER_H)
        .px(16.0)
        .gap(8.0)
        .center_y()
        .child(text(title).font(dlg::TITLE).color(p.text).grow(1.0).shrink().min_w(0.0))
        .child(close_btn);

    let content_h = if empty {
        dlg::COMPACT_EMPTY_H
    } else {
        LIST_PAD * 2.0 + rows.len() as f32 * ROW_H + (rows.len().saturating_sub(1) as f32) * ROW_GAP
    };
    let win = dialog_window(cx, s.zoom());
    let max_h = DialogSize::Large.height(win[1]);
    let max_list_h = (max_h - HEADER_H - FOOTER_H - DIVIDER_H).max(0.0);
    let scroll_h = content_h.min(max_list_h);

    let body = if empty {
        col()
            .key("stash-list")
            .role("listbox")
            .label_static(title)
            .w_full()
            .child(dlg::compact_empty_box(p, "stash-empty", Some(t!("rune.stash.empty"))))
    } else {
        col()
            .key("stash-list")
            .role("listbox")
            .label_static(title)
            .w_full()
            .px(LIST_PAD)
            .py(LIST_PAD)
            .gap(ROW_GAP)
            .children(rows)
    };
    let scroll = scroller("stash-scroll")
        .bar(Bar::MenuScroll)
        .build::<H>(p, col().w_full().h(scroll_h).shrink().min_h(0.0), body);

    let mut hints = Vec::new();
    if !empty {
        hints.push(hint(
            p,
            "navigate",
            vec!["↑".to_owned(), "↓".to_owned()],
            t!("dialog.model.hint.navigate"),
        ));
        hints.push(hint(p, "select", vec!["⏎".to_owned()], t!("dialog.model.hint.select")));
        hints.push(hint(
            p,
            "delete",
            vec![t!("common.key.delete").to_owned()],
            t!("common.delete"),
        ));
    }
    hints.push(hint(p, "close", vec![t!("common.key.esc").to_owned()], t!("common.close")));
    let footer = row()
        .key("stash-footer")
        .w_full()
        .h(FOOTER_H)
        .px(16.0)
        .gap(12.0)
        .center_y()
        .children(hints);

    let card = widgets::dialog_card(p, widgets::DialogKind::List)
        .key("stash")
        .label_static(title)
        .clip_soft(0.0)
        .focusable(true)
        .autofocus()
        .no_focus_ring()
        .modal_tx(true, |s: &mut H, tx: &mut Tx| close(s, tx))
        .on_press(|_: &mut H| {})
        .child(header)
        .child(rune::hairline(p.border).key("stash-divider").w_full())
        .child(scroll)
        .child(footer);
    sized_modal("stash-dialog", p, DialogSize::Large, Fit::Content, win, card)
}
