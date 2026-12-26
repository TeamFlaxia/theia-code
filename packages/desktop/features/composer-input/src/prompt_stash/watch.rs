//! Debounced watcher for the shared stash file, waking the desktop window so the list reloads.

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use notify::{RecommendedWatcher, RecursiveMode, Watcher as _};
use rune::Waker;

pub struct Watch {
    _watcher: RecommendedWatcher,
}

pub fn start(state: &Path, filename: &str, dirty: Arc<AtomicBool>, wake: Waker) -> Option<Watch> {
    if disabled() || std::fs::create_dir_all(state).is_err() {
        return None;
    }
    let (tx, rx) = std::sync::mpsc::channel::<()>();
    let target = filename.to_owned();
    let mut watcher = notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
        let Ok(event) = result else { return };
        let hit = event.paths.iter().any(|path| {
            path.file_name().is_some_and(|name| name.to_string_lossy() == target)
        });
        if hit {
            let _sent = tx.send(());
        }
    })
    .ok()?;
    watcher.watch(state, RecursiveMode::NonRecursive).ok()?;
    std::thread::Builder::new()
        .name("prompt-stash-watch".into())
        .spawn(move || {
            while rx.recv().is_ok() {
                while rx.recv_timeout(Duration::from_millis(50)).is_ok() {}
                dirty.store(true, Ordering::Release);
                wake();
            }
        })
        .ok()?;
    Some(Watch { _watcher: watcher })
}

/// `safeWatch`'s disable switches: `OPENCODE_FILEWATCHER_DISABLE`, else
/// `OPENCODE_DISABLE_FILEWATCHER`, is `1` or `true` (case-insensitive).
fn disabled() -> bool {
    rune::env::var("OPENCODE_FILEWATCHER_DISABLE")
        .or_else(|| rune::env::var("OPENCODE_DISABLE_FILEWATCHER"))
        .is_some_and(|value| value == "1" || value.to_lowercase() == "true")
}
