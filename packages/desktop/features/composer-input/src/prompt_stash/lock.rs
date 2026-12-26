//! Shared directory lock compatible with the TypeScript TUI's `Flock` (`packages/util/src/flock.ts`)
//! and `opencode-local`'s `lock` module: `<state>/locks/<sha1(file)>.lock` with heartbeat,
//! meta/token files, stale recovery and a breaker directory.

use std::ffi::OsString;
use std::fs;
use std::io::{self, Write as _};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const STALE_MS: u64 = 60_000;
const TIMEOUT_MS: u64 = 300_000;
const HEARTBEAT_MS: u64 = 20_000;

static NEXT_TOKEN: AtomicU64 = AtomicU64::new(1);

type Heartbeat = (mpsc::Sender<()>, thread::JoinHandle<()>);

/// Run `f` while holding the shared directory lock for `file`.
pub fn with_lock<T>(state: &Path, file: &Path, f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    let locks = state.join("locks");
    let key = file.to_string_lossy();
    let lock = locks.join(format!("{}.lock", sha1_hex(&key)));
    let (token, heartbeat) = acquire(&locks, &lock, &key)?;
    let mut guard = Unlock { lock, token, heartbeat, released: false };
    let result = f();
    let released = guard.release();
    match result {
        Ok(value) => released.map(|()| value),
        Err(error) => {
            drop(released);
            Err(error)
        }
    }
}

struct Unlock {
    lock: PathBuf,
    token: String,
    heartbeat: Option<Heartbeat>,
    released: bool,
}

impl Unlock {
    fn release(&mut self) -> Result<(), String> {
        if self.released {
            return Ok(());
        }
        self.released = true;
        self.stop_heartbeat();
        let meta = fs::read_to_string(self.lock.join("meta.json")).map_err(|error| {
            if error.kind() == io::ErrorKind::NotFound {
                "Refusing to release: lock is compromised (metadata missing).".to_owned()
            } else {
                format!("read lock metadata: {error}")
            }
        })?;
        let parsed: serde_json::Value = serde_json::from_str(&meta)
            .map_err(|_| "Refusing to release: lock is compromised (metadata invalid).".to_owned())?;
        if parsed.get("token").and_then(|token| token.as_str()) != Some(self.token.as_str()) {
            return Err("Refusing to release: lock token mismatch (not the owner).".to_owned());
        }
        fs::remove_dir_all(&self.lock).map_err(|error| format!("release lock {}: {error}", self.lock.display()))
    }

    fn stop_heartbeat(&mut self) {
        if let Some((stop, handle)) = self.heartbeat.take() {
            drop(stop);
            drop(handle.join());
        }
    }
}

impl Drop for Unlock {
    fn drop(&mut self) {
        drop(self.release());
    }
}

fn acquire(locks: &Path, lock: &Path, key: &str) -> Result<(String, Option<Heartbeat>), String> {
    if let Err(err) = fs::create_dir_all(locks) {
        return Err(format!("lock directory {}: {err}", locks.display()));
    }
    let deadline = Instant::now() + Duration::from_millis(TIMEOUT_MS);
    let mut backoff = 100u64;
    loop {
        match make_dir(lock) {
            Ok(()) => break,
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {}
            Err(err) => return Err(format!("create lock {}: {err}", lock.display())),
        }
        if stale(lock).unwrap_or(false) && break_stale(locks, lock) {
            continue;
        }
        if Instant::now() >= deadline {
            return Err(format!("Timed out waiting for lock {}", lock.display()));
        }
        let remaining = deadline.saturating_duration_since(Instant::now()).as_millis() as u64;
        let sleep = backoff.min(2_000).min(remaining).max(1);
        thread::sleep(Duration::from_millis(sleep));
        backoff = ((backoff as f64) * 1.7) as u64 + 1;
    }
    let token = token();
    init(lock, key, &token)?;
    let heartbeat = start_heartbeat(lock.join("heartbeat"));
    Ok((token, heartbeat))
}

fn start_heartbeat(heartbeat: PathBuf) -> Option<Heartbeat> {
    let (stop, stopped) = mpsc::channel();
    let handle = thread::Builder::new()
        .name("prompt-stash-lock".into())
        .spawn(move || {
            while let Err(mpsc::RecvTimeoutError::Timeout) = stopped.recv_timeout(Duration::from_millis(HEARTBEAT_MS)) {
                touch(&heartbeat, rune::time::system_now());
            }
        })
        .ok()?;
    Some((stop, handle))
}

fn init(lock: &Path, key: &str, token: &str) -> Result<(), String> {
    let heartbeat = lock.join("heartbeat");
    let meta = lock.join("meta.json");
    let write = || -> io::Result<()> {
        let mut hb = fs::OpenOptions::new().create_new(true).write(true).open(&heartbeat)?;
        hb.flush()?;
        let body = serde_json::json!({
            "token": token,
            "pid": std::process::id(),
            "hostname": hostname(),
            "createdAt": iso_now(),
        });
        let text = serde_json::to_string_pretty(&body).unwrap_or_default();
        let mut file = fs::OpenOptions::new().create_new(true).write(true).open(&meta)?;
        file.write_all(text.as_bytes())?;
        file.flush()?;
        Ok(())
    };
    if let Err(err) = write() {
        drop(fs::remove_dir_all(lock));
        return Err(format!("init lock {} for {key}: {err}", lock.display()));
    }
    Ok(())
}

fn stale(lock: &Path) -> Option<bool> {
    let modified = ["heartbeat", "meta.json"]
        .iter()
        .find_map(|name| {
            let path = lock.join(name);
            fs::metadata(&path).ok().and_then(|meta| meta.modified().ok())
        })
        .or_else(|| fs::metadata(lock).ok().and_then(|meta| meta.modified().ok()))?;
    let elapsed = rune::time::system_now().duration_since(modified).unwrap_or(Duration::ZERO);
    Some(elapsed.as_millis() as u64 > STALE_MS)
}

fn break_stale(locks: &Path, lock: &Path) -> bool {
    let breaker = locks.join(format!("{}.breaker", lock.file_name().unwrap_or_default().to_string_lossy()));
    if make_dir(&breaker).is_ok() {
        let cleaned = if stale(lock).unwrap_or(false) {
            drop(fs::remove_dir_all(lock));
            true
        } else {
            false
        };
        drop(fs::remove_dir_all(&breaker));
        return cleaned;
    }
    if let Ok(meta) = fs::metadata(&breaker)
        && let Ok(modified) = meta.modified()
        && modified.elapsed().unwrap_or(Duration::ZERO) > Duration::from_millis(STALE_MS)
    {
        drop(fs::remove_dir_all(&breaker));
    }
    false
}

fn make_dir(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt as _;
        fs::DirBuilder::new().mode(0o700).create(path)
    }
    #[cfg(not(unix))]
    {
        fs::create_dir(path)
    }
}

pub fn temp_suffix() -> String {
    format!("{}-{}", std::process::id(), NEXT_TOKEN.fetch_add(1, Ordering::Relaxed))
}

fn touch(path: &Path, time: SystemTime) {
    if let Ok(file) = fs::OpenOptions::new().write(true).open(path) {
        drop(file.set_modified(time));
    }
}

fn sha1_hex(input: &str) -> String {
    use sha1::{Digest, Sha1};
    let mut hasher = Sha1::new();
    hasher.update(input.as_bytes());
    hasher.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

fn token() -> String {
    let seq = NEXT_TOKEN.fetch_add(1, Ordering::Relaxed);
    let nanos = rune::time::system_now().duration_since(UNIX_EPOCH).unwrap_or(Duration::ZERO).as_nanos();
    format!("{}-{nanos}-{seq}", std::process::id())
}

fn now_ms() -> u64 {
    rune::time::system_now().duration_since(UNIX_EPOCH).unwrap_or(Duration::ZERO).as_millis() as u64
}

fn iso_now() -> String {
    let ms = now_ms();
    let total_seconds = (ms / 1000) as i64;
    let days = total_seconds.div_euclid(86_400);
    let seconds = total_seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = seconds / 3600;
    let minute = (seconds % 3600) / 60;
    let second = seconds % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{:03}Z", ms % 1000)
}

// Howard Hinnant's `civil_from_days`, UTC calendar date for days since 1970-01-01.
fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (if month <= 2 { year + 1 } else { year }, month, day)
}

fn hostname() -> String {
    std::env::var_os("HOSTNAME")
        .or_else(|| std::env::var_os("COMPUTERNAME"))
        .map(OsString::into_string)
        .and_then(Result::ok)
        .unwrap_or_default()
}
