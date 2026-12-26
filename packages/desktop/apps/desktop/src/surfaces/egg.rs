//! Desktop host adapter for `opencode-feature-egg` (`features/egg`).
//!
//! On `wasm32`, the 3D `wgpu` pin board, Brick Breaker game, and Web Audio synth are omitted to
//! keep `app_bg.wasm` lean; only the static new-session wordmark and a zero-sized `EGG` slot
//! remain so `view::draft` and `view::mod` work identically without `opencode-feature-egg`.

use opencode_kernel::Slot;

pub(crate) static EGG: Slot<Egg> = Slot::new();

#[cfg(not(target_arch = "wasm32"))]
mod native {
    pub use opencode_feature_egg::*;

    use opencode_kernel::{CommandEntry, Feature, KernelBuilder};

    use super::EGG;
    use crate::{App, Route};

    impl opencode_feature_egg::EggHost for App {
        fn egg(&self) -> &Egg {
            // Untracked: egg frames step and draw without the view running; `egg::poll` says when
            // the view must rebuild.
            self.kernel.slots.untracked(&EGG)
        }

        fn egg_mut(&mut self) -> &mut Egg {
            self.kernel.slots.get_mut(&EGG)
        }

        fn is_draft_route(&self) -> bool {
            matches!(&*self.route, Route::Draft(_))
        }

        fn interface_sounds(&self) -> bool {
            self.settings.sounds.interface
        }

        fn focus_composer(&mut self) {
            self.composer.focused = true;
        }
    }

    /// Kernel feature registration for the new-session Easter egg.
    pub struct EggFeature;

    impl Feature<App> for EggFeature {
        fn id(&self) -> &'static str {
            "feature.egg"
        }

        fn register(&self, builder: &mut KernelBuilder<App>) {
            builder.register_slot(&EGG);
            builder.add_command(
                CommandEntry::from_key(
                    "egg.play",
                    opencode_i18n::key!("rune.egg.play"),
                    crate::commands::order::EGG_PLAY,
                    |s, tx| run_play_command(s, tx),
                )
                .when(|s| can_play_command(s)),
            );
            builder.schedule(
                crate::tick::stage::INGEST_LOCAL,
                "egg.poll",
                |s, now, tx| poll(s, now, tx),
            );
            builder.add_visibility("egg.visibility", |s, shown, tx| visibility(s, shown, tx));
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub use native::*;

#[cfg(target_arch = "wasm32")]
mod web {
    use opencode_kernel::{Feature, KernelBuilder};

    use super::EGG;
    use crate::App;

    #[derive(Default)]
    pub struct Egg;

    /// Kernel feature registration for the no-op browser wordmark slot.
    pub struct EggFeature;

    impl Feature<App> for EggFeature {
        fn id(&self) -> &'static str {
            "feature.egg"
        }

        fn register(&self, builder: &mut KernelBuilder<App>) {
            builder.register_slot(&EGG);
        }
    }

    pub mod view {
        use opencode_ui::palette::Pal;
        use rune::{El, LineCap, LineJoin, Path, Shape, StrokeStyle, canvas, el, row};

        use crate::App;

        /// The flat new-session Theia Code mark (`features/egg/src/view.rs`), without the
        /// interactive Easter egg.
        pub fn wordmark(_s: &App, p: &Pal, width: f32, top: Option<f32>, _dark: bool) -> El {
            let width = f64::from(if width > 0.0 { width } else { 1280.0 });
            let span = 0.8 * (width - 48.0).min(720.0);
            let content = (width - 48.0).min(880.0);
            let bx = 24.0 + (width - 48.0 - content) / 2.0 + (content - span) / 2.0;
            let by = f64::from(top.unwrap_or(0.0));
            let bw = span;
            let bh = span * 42.0 / 234.0;
            let pitch = (bw / 78.0).round().max(3.0);
            let sx = (bx + (bw - pitch * 78.0) / 2.0).round();
            let sy = (by + (bh - pitch * 14.0) / 2.0).round();
            let k = (pitch / 3.0) as f32;
            let at = [(sx - bx) as f32, (sy - by) as f32];
            let (stem, weak) = letter_colors(p);
            let (stem, weak) = (stem.alpha(stem.a * 0.16), weak.alpha(weak.a * 0.16));
            let still = logo_at(k, stem, weak)
                .key("wordmark")
                .absolute(at[0], at[1]);
            let boxed = el()
                .key("wordmark-box")
                .w(bw as f32)
                .h(bh as f32)
                .instant_changes()
                .child(still);
            row()
                .key("wordmark-row")
                .w_full()
                .justify_center()
                .child(boxed)
        }

        fn logo_at(k: f32, stem: rune::Color, _weak: rune::Color) -> El {
            // The prism/eye mark fitted into the 234x42 stage, as `features/egg/src/view.rs`.
            const PATHS: [&str; 2] = [
                "M102.5625 21Q117 1.9688 131.4375 21Q117 40.0312 102.5625 21Z",
                "M102.5625 21Q117 40.0312 131.4375 21",
            ];
            const T_BARS: [[f32; 4]; 2] = [
                [109.9453, 16.0781, 14.1094, 3.2812],
                [115.3594, 16.0781, 3.2812, 10.1719],
            ];
            static PARSED: std::sync::OnceLock<[Path; 2]> = std::sync::OnceLock::new();
            let paths = PARSED.get_or_init(|| std::array::from_fn(|i| Path::from_svg(PATHS[i])));
            let style = StrokeStyle::new()
                .with_cap(LineCap::Butt)
                .with_join(LineJoin::Round);
            let amber = rune::color::hex("#E8A33D").unwrap_or(stem).alpha(stem.a);
            let shape = Shape::new()
                .view_box(234.0, 42.0)
                .stroke_path_styled(&paths[0], 3.4453, &style, stem)
                .stroke_path_styled(&paths[1], 3.4453, &style, amber)
                .rounded_rect(T_BARS[0], 0.6562, stem)
                .rounded_rect(T_BARS[1], 0.6562, stem);
            canvas(shape)
                .size(78.0 * 3.0 * k, 14.0 * 3.0 * k)
                .dir(rune::Direction::Ltr)
        }

        fn letter_colors(p: &Pal) -> (rune::Color, rune::Color) {
            let hex = |h: &str| rune::color::hex(h).unwrap_or(rune::Color::BLACK);
            match (p.theme, p.dark) {
                (0, true) => (hex("#7e7e7e"), hex("#343434")),
                (0, false) => (hex("#8f8f8f"), hex("#8f8f8f").alpha(0.3)),
                (_, _) => (p.standard.icon, p.standard.icon.alpha(0.3)),
            }
        }
    }
}

#[cfg(target_arch = "wasm32")]
pub use web::*;
