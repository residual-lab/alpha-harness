use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Mutex, OnceLock, PoisonError};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value, json};
use tauri::{AppHandle, Emitter, Manager, Url};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

use crate::Status;

pub const BUILD_VERSION: &str = match option_env!("ALPHA_HARNESS_VERSION") {
    Some(version) => version,
    None => "0.0.0",
};
const REPOSITORY: &str = "residual-lab/alpha-harness";
const REPOSITORY_VARIABLE: &str = "ALPHA_HARNESS_REPOSITORY";

const HOME_VARIABLE: &str = "ALPHA_HARNESS_HOME";
const LAUNCHER_VARIABLE: &str = "ALPHA_HARNESS_LAUNCHER";
const PID_VARIABLE: &str = "ALPHA_HARNESS_LAUNCHER_PID";
const SHELL_VARIABLE: &str = "ALPHA_HARNESS_SHELL";

const BUILT_WHEEL_SHA256: Option<&str> = option_env!("ALPHA_HARNESS_WHEEL_SHA256");

const REQUEST_FILE: &str = "update-request.json";
const ERROR_FILE: &str = "update-error.json";
const SERVED_FILE: &str = "served.json";
const OUTGROWN_FILE: &str = "launcher-upgrade.txt";
const ACTIVE_FILE: &str = "active-slot.txt";
const LOCK_FILE: &str = "running.lock";
const DESKTOP_FILE: &str = "desktop-app.txt";
const CLAIM_WAIT: Duration = Duration::from_secs(15);
const LOG_FILE: &str = "launcher.log";
const LOG_LIMIT: u64 = 10 * 1024 * 1024;
const LOG_TAIL: u64 = 64 * 1024;
const DRAIN: Duration = Duration::from_secs(2);
const APP_PORT: u16 = 8000;
const SLOTS: [&str; 2] = ["a", "b"];
const INSTALL_TIMEOUT: Duration = Duration::from_mins(30);
const INSTALL_ATTEMPTS: u32 = 3;
const QUIT_TIMEOUT: Duration = Duration::from_secs(15);
const START_TIMEOUT: Duration = Duration::from_mins(1);
const POLL: Duration = Duration::from_millis(250);
const SLOW_START: Duration = Duration::from_mins(2);
const SLOW_START_TEXT: &str = "Still starting. The first start after an update can take a few \
    minutes. Open Log Folder in the tray menu shows what it is doing.";
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

static QUITTING: AtomicBool = AtomicBool::new(false);
static CHILD: Mutex<Option<Child>> = Mutex::new(None);
static ROOT: OnceLock<PathBuf> = OnceLock::new();
static LOCK: OnceLock<File> = OnceLock::new();
static SPLASH: OnceLock<Url> = OnceLock::new();
static DONE: AtomicBool = AtomicBool::new(false);

pub fn home() -> PathBuf {
    if let Some(path) = std::env::var_os(HOME_VARIABLE).filter(|v| !v.is_empty()) {
        return path.into();
    }
    let user = std::env::home_dir().unwrap_or_default();
    let base = if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA")
            .filter(|v| !v.is_empty())
            .map_or_else(|| user.join("AppData").join("Local"), PathBuf::from)
    } else if cfg!(target_os = "macos") {
        user.join("Library").join("Application Support")
    } else {
        xdg_data(&user)
    };
    base.join("AlphaHarness")
}

fn xdg_data(user: &Path) -> PathBuf {
    std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .unwrap_or_else(|| user.join(".local").join("share"))
}

#[cfg(target_os = "linux")]
fn forget_old_launcher() {
    let Some(user) = std::env::home_dir() else {
        return;
    };
    let entry = xdg_data(&user)
        .join("applications")
        .join("alpha-harness.desktop");
    if fs::read_to_string(&entry)
        .is_ok_and(|text| text.contains("Comment=Alpha generation for WorldQuant BRAIN"))
        && fs::remove_file(&entry).is_ok()
    {
        note("removed the old launcher's applications menu entry");
    }
}

fn root() -> &'static Path {
    ROOT.get_or_init(home)
}

fn download() -> String {
    let repository = std::env::var(REPOSITORY_VARIABLE)
        .ok()
        .filter(|r| !r.is_empty())
        .unwrap_or_else(|| REPOSITORY.to_owned());
    format!("https://github.com/{repository}/releases/download")
}

fn stamp() -> String {
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let (days, rest) = (seconds / 86_400, seconds % 86_400);
    let z = days.cast_signed() + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02} {:02}:{:02}:{:02}Z",
        rest / 3600,
        rest / 60 % 60,
        rest % 60
    )
}

pub fn note(message: &str) {
    let line = format!("{} {message}\n", stamp());
    log()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .append(line.as_bytes());
}

struct Log {
    path: PathBuf,
    file: Option<File>,
    written: u64,
    limit: u64,
}

impl Log {
    fn new(path: PathBuf, limit: u64) -> Self {
        Self {
            path,
            file: None,
            written: 0,
            limit,
        }
    }

    fn append(&mut self, bytes: &[u8]) {
        if self.file.is_none() {
            self.file = open_log(&self.path);
            self.written = self
                .file
                .as_ref()
                .and_then(|file| file.metadata().ok())
                .map_or(0, |meta| meta.len());
        }
        if let Some(file) = &mut self.file
            && file.write_all(bytes).is_ok()
        {
            self.written += bytes.len() as u64;
        }
        if self.written > self.limit {
            self.file = None;
            let mut previous = self.path.clone().into_os_string();
            previous.push(".1");
            let _ = fs::rename(&self.path, previous);
            self.file = open_log(&self.path);
            self.written = 0;
        }
    }
}

fn open_log(path: &Path) -> Option<File> {
    OpenOptions::new().create(true).append(true).open(path).ok()
}

fn log() -> &'static Mutex<Log> {
    static LOG: OnceLock<Mutex<Log>> = OnceLock::new();
    LOG.get_or_init(|| Mutex::new(Log::new(root().join(LOG_FILE), LOG_LIMIT)))
}

fn pump(pipe: impl Read, log: &Mutex<Log>, mut seen: impl FnMut(&str)) {
    let mut pipe = BufReader::new(pipe);
    let mut line = Vec::new();
    while pipe.read_until(b'\n', &mut line).is_ok_and(|read| read > 0) {
        if !line.ends_with(b"\n") {
            line.push(b'\n');
        }
        log.lock()
            .unwrap_or_else(PoisonError::into_inner)
            .append(&line);
        seen(&String::from_utf8_lossy(&line));
        line.clear();
    }
}

fn recent(lines: usize) -> String {
    let read = || -> std::io::Result<String> {
        let mut log = File::open(root().join(LOG_FILE))?;
        let end = log.seek(SeekFrom::End(0))?;
        let start = end.saturating_sub(LOG_TAIL);
        log.seek(SeekFrom::Start(start))?;
        let mut bytes = Vec::new();
        log.read_to_end(&mut bytes)?;
        let text = String::from_utf8_lossy(&bytes).into_owned();
        Ok(match text.split_once('\n') {
            Some((_, rest)) if start > 0 => rest.to_owned(),
            _ => text,
        })
    };
    match read() {
        Ok(tail) => {
            let all: Vec<&str> = tail.lines().collect();
            all[all.len().saturating_sub(lines)..].join("\n")
        }
        Err(error) => format!("(the log could not be read: {error})"),
    }
}

fn status(app: &AppHandle, text: &str) {
    note(text);
    if let Ok(mut current) = app.state::<Status>().0.lock() {
        text.clone_into(&mut current);
    }
    let _ = app.emit("startup", text);
}

fn fail(app: &AppHandle, message: &str) {
    note(&format!("FATAL {message}"));
    let log = root().join(LOG_FILE);
    app.dialog()
        .message(format!("{message}\n\nDetails: {}", log.display()))
        .title("Alpha Harness")
        .kind(MessageDialogKind::Error)
        .blocking_show();
}

fn patiently(mut change: impl FnMut() -> std::io::Result<()>) -> std::io::Result<()> {
    let mut tries = 0;
    loop {
        match change() {
            Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied && tries < 5 => {
                tries += 1;
                thread::sleep(Duration::from_millis(50));
            }
            done => return done,
        }
    }
}

fn write_atomic(path: &Path, contents: impl AsRef<[u8]>) -> std::io::Result<()> {
    let partial = path.with_extension("partial");
    let mut file = File::create(&partial)?;
    file.write_all(contents.as_ref())?;
    file.sync_all()?;
    drop(file);
    patiently(|| fs::rename(&partial, path))
}

fn read_json(path: &Path) -> Map<String, Value> {
    fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default()
}

fn text_of(body: &Map<String, Value>, key: &str) -> Option<String> {
    body.get(key).and_then(Value::as_str).map(str::to_owned)
}

fn other(slot: &str) -> &'static str {
    if slot == "a" { "b" } else { "a" }
}

fn active() -> &'static str {
    let recorded = fs::read_to_string(root().join(ACTIVE_FILE)).unwrap_or_default();
    SLOTS
        .into_iter()
        .find(|s| *s == recorded.trim())
        .unwrap_or("a")
}

fn activate(slot: &str) {
    if let Err(error) = write_atomic(&root().join(ACTIVE_FILE), slot) {
        note(&format!("could not record the active slot: {error}"));
    }
    note(&format!("active slot -> {slot}"));
}

fn venv_python(slot: &str) -> PathBuf {
    let venv = root().join(format!("venv-{slot}"));
    if cfg!(windows) {
        venv.join("Scripts").join("python.exe")
    } else {
        venv.join("bin").join("python")
    }
}

fn venv_pythonw(slot: &str) -> PathBuf {
    if cfg!(windows) {
        root()
            .join(format!("venv-{slot}"))
            .join("Scripts")
            .join("pythonw.exe")
    } else {
        venv_python(slot)
    }
}

fn marker(slot: &str) -> PathBuf {
    root().join(format!("slot-{slot}.json"))
}

fn slot_version(slot: &str) -> Option<String> {
    if !venv_python(slot).exists() {
        return None;
    }
    text_of(&read_json(&marker(slot)), "version")
}

fn proven(slot: &str) -> bool {
    read_json(&marker(slot)).get("served") != Some(&Value::Bool(false))
}

fn prove(slot: &str) {
    let mut body = read_json(&marker(slot));
    if body.get("served") == Some(&Value::Bool(false)) {
        body.insert("served".into(), Value::Bool(true));
        let _ = write_atomic(&marker(slot), Value::Object(body).to_string());
    }
}

fn requested() -> Option<String> {
    text_of(&read_json(&root().join(REQUEST_FILE)), "version").filter(|v| {
        !v.is_empty()
            && v.chars()
                .all(|c| c.is_ascii_alphanumeric() || ".+-".contains(c))
    })
}

fn requested_wheel(version: &str) -> Option<String> {
    let release = format!("{}/v{version}/", download());
    text_of(&read_json(&root().join(REQUEST_FILE)), "wheelUrl")
        .filter(|url| url.starts_with(&release) && !url.contains(".."))
}

fn requested_digest() -> Option<String> {
    text_of(&read_json(&root().join(REQUEST_FILE)), "wheelDigest")
        .and_then(|digest| digest.strip_prefix("sha256:").map(str::to_ascii_lowercase))
        .filter(|hex| hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn release_of(version: &str) -> (Vec<u64>, bool, u64) {
    let lead: String = version
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect();
    let numbers = lead
        .split('.')
        .map_while(|part| part.parse().ok())
        .collect();
    let rest = &version[lead.len()..];
    let candidate = rest.strip_prefix("rc").and_then(|n| n.parse().ok());
    (numbers, rest.is_empty(), candidate.unwrap_or(0))
}

fn outgrown(running: Option<&str>) -> bool {
    let Some(running) = running else { return false };
    if release_of(BUILD_VERSION) <= release_of(running) {
        return false;
    }
    let tried = fs::read_to_string(root().join(OUTGROWN_FILE)).unwrap_or_default();
    tried.trim() != BUILD_VERSION
}

fn note_failure(version: &str, reason: &str) {
    let time = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0.0, |d| d.as_secs_f64());
    let reason: String = reason.chars().take(400).collect();
    let body = json!({"version": version, "error": reason, "time": time});
    let _ = write_atomic(&root().join(ERROR_FILE), body.to_string());
}

fn find_uv() -> Option<PathBuf> {
    let exe = if cfg!(windows) { ".exe" } else { "" };
    let beside = std::env::current_exe()
        .ok()?
        .parent()?
        .join(format!("alpha-harness-uv{exe}"));
    [beside, root().join(format!("uv{exe}"))]
        .into_iter()
        .find(|path| path.exists())
}

fn quiet(command: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

#[cfg(unix)]
fn contain(command: &mut Command) -> &mut Command {
    use std::os::fd::AsRawFd;
    use std::os::unix::process::CommandExt;

    let lock = LOCK.get().map(AsRawFd::as_raw_fd);
    #[cfg(target_os = "linux")]
    let parent = std::process::id();
    command.process_group(0);
    unsafe {
        command.pre_exec(move || {
            if let Some(fd) = lock {
                let flags = libc::fcntl(fd, libc::F_GETFD);
                libc::fcntl(fd, libc::F_SETFD, flags & !libc::FD_CLOEXEC);
            }
            #[cfg(target_os = "linux")]
            if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) == 0
                && u32::try_from(libc::getppid()).ok() != Some(parent)
            {
                libc::_exit(1);
            }
            Ok(())
        })
    }
}

#[cfg(not(unix))]
fn contain(command: &mut Command) -> &mut Command {
    command
}

fn stop(child: &mut Child) {
    #[cfg(unix)]
    if let Ok(group) = i32::try_from(child.id()) {
        unsafe {
            libc::kill(-group, libc::SIGKILL);
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn run_uv(app: &AppHandle, uv: &Path, arguments: &[&str], downloads: u32) -> Result<(), String> {
    let mut command = Command::new(uv);
    command
        .args(arguments)
        .env("UV_HTTP_TIMEOUT", "120")
        .env("UV_HTTP_RETRIES", "5")
        .env("UV_CONCURRENT_DOWNLOADS", downloads.to_string())
        .env("UV_PYTHON_INSTALL_DIR", root().join("python"))
        .env("UV_CACHE_DIR", root().join("cache"))
        .env("UV_NO_CONFIG", "1")
        .env("UV_PYTHON_PREFERENCE", "only-managed")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let what = arguments.first().copied().unwrap_or("uv");
    let mut child = contain(quiet(&mut command))
        .spawn()
        .map_err(|e| format!("uv {what} failed: {e}"))?;
    #[cfg(windows)]
    if !job::adopt(&child) {
        note("could not tie uv to this program's lifetime");
    }
    let stderr = child.stderr.take();
    let page = app.clone();
    let reader = thread::spawn(move || {
        let mut text = String::new();
        let Some(stderr) = stderr else { return text };
        let mut stderr = BufReader::new(stderr);
        let mut line = Vec::new();
        while stderr
            .read_until(b'\n', &mut line)
            .is_ok_and(|read| read > 0)
        {
            let piece = String::from_utf8_lossy(&line);
            let shown = piece.trim();
            if ["Download", "Resolved", "Prepared", "Installed"]
                .iter()
                .any(|step| shown.starts_with(step))
            {
                let _ = page.emit("startup-detail", shown);
            }
            text.push_str(&piece);
            line.clear();
        }
        text
    });
    let deadline = Instant::now() + INSTALL_TIMEOUT;
    let status = loop {
        if QUITTING.load(Ordering::SeqCst) {
            stop(&mut child);
            return Err("stopped by Quit".into());
        }
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < deadline => thread::sleep(POLL),
            _ => {
                stop(&mut child);
                break None;
            }
        }
    };
    let errors = if status.is_some() {
        reader.join().unwrap_or_default()
    } else {
        String::new()
    };
    let tail = |limit: usize| -> String {
        let trimmed = errors.trim();
        let skip = trimmed.chars().count().saturating_sub(limit);
        trimmed.chars().skip(skip).collect()
    };
    let code = status.and_then(|s| s.code());
    note(&format!("uv {what} -> {code:?} {}", tail(2000)));
    match status {
        Some(s) if s.success() => Ok(()),
        Some(_) => Err(format!("uv {what} failed: {}", tail(400))),
        None => Err(format!(
            "uv {what} did not finish within {} minutes",
            INSTALL_TIMEOUT.as_secs() / 60
        )),
    }
}

fn install(
    app: &AppHandle,
    uv: &Path,
    slot: &str,
    version: &str,
    wheel: Option<String>,
    digest: Option<String>,
) -> Result<(), String> {
    let base = download();
    let local = if cfg!(debug_assertions) {
        std::env::var("ALPHA_HARNESS_WHEEL").ok()
    } else {
        None
    };
    let constraints = local.as_deref().map_or_else(
        || format!("{base}/v{version}/constraints.txt"),
        |path| {
            Path::new(path)
                .with_file_name("constraints.txt")
                .to_string_lossy()
                .into_owned()
        },
    );
    let sha256 = BUILT_WHEEL_SHA256
        .filter(|_| version == BUILD_VERSION)
        .map(str::to_owned)
        .or(digest)
        .filter(|_| local.is_none());
    let wheel = local
        .or(wheel)
        .unwrap_or_else(|| format!("{base}/v{version}/alpha_harness-{version}-py3-none-any.whl"));
    let wheel = match &sha256 {
        Some(sha256) => format!("{wheel}#sha256={sha256}"),
        None => wheel,
    };
    note(&format!("installing {version} from {wheel}"));
    let _ = fs::remove_file(marker(slot));
    let venv = root().join(format!("venv-{slot}"));
    let python = venv_python(slot);
    let python = python.to_string_lossy();
    let mut arguments = vec![
        "pip",
        "install",
        "--python",
        &python,
        "-c",
        &constraints,
        &wheel,
    ];
    if sha256.is_some() {
        arguments.push("--require-hashes");
    }
    let mut attempt = 1;
    loop {
        let _ = fs::remove_dir_all(&venv);
        let downloads = if attempt == 1 { 2 } else { 1 };
        let tried = run_uv(
            app,
            uv,
            &["venv", "--python", "3.14", &venv.to_string_lossy()],
            downloads,
        )
        .and_then(|()| run_uv(app, uv, &arguments, downloads));
        match tried {
            Err(error) if attempt < INSTALL_ATTEMPTS && !QUITTING.load(Ordering::SeqCst) => {
                note(&format!("install attempt {attempt} failed: {error}"));
                attempt += 1;
                status(
                    app,
                    &format!(
                        "The download was interrupted. Trying again ({attempt} of \
                         {INSTALL_ATTEMPTS}), one file at a time…"
                    ),
                );
            }
            result => break result?,
        }
    }
    let body = json!({"version": version, "served": false});
    write_atomic(&marker(slot), body.to_string())
        .map_err(|e| format!("could not record the install: {e}"))?;
    note(&format!("installed {version} into slot {slot}"));
    Ok(())
}

#[cfg(windows)]
mod job {
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;
    use std::sync::OnceLock;

    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_BREAKAWAY_OK,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JobObjectExtendedLimitInformation, SetInformationJobObject,
    };

    struct Job(HANDLE);
    unsafe impl Send for Job {}
    unsafe impl Sync for Job {}

    static JOB: OnceLock<Option<Job>> = OnceLock::new();

    fn create() -> Option<Job> {
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return None;
            }
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            limits.BasicLimitInformation.LimitFlags =
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
            let size = u32::try_from(size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>()).ok()?;
            let set = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&raw const limits).cast(),
                size,
            );
            (set != 0).then_some(Job(job))
        }
    }

    pub fn adopt(child: &Child) -> bool {
        let Some(job) = JOB.get_or_init(create) else {
            return false;
        };
        unsafe { AssignProcessToJobObject(job.0, child.as_raw_handle()) != 0 }
    }
}

#[cfg(unix)]
fn exit_of(child: &Child) -> impl FnOnce() + Send + 'static {
    let pid = child.id();
    move || {
        let mut info = std::mem::MaybeUninit::<libc::siginfo_t>::uninit();
        loop {
            let waited = unsafe {
                libc::waitid(
                    libc::P_PID,
                    pid,
                    info.as_mut_ptr(),
                    libc::WEXITED | libc::WNOWAIT,
                )
            };
            if waited == 0
                || std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted
            {
                return;
            }
        }
    }
}

#[cfg(windows)]
fn exit_of(child: &Child) -> impl FnOnce() + Send + 'static {
    use std::os::windows::io::{AsHandle, AsRawHandle};

    use windows_sys::Win32::System::Threading::{INFINITE, WaitForSingleObject};

    let process = child.as_handle().try_clone_to_owned();
    move || {
        if let Ok(process) = process {
            unsafe { WaitForSingleObject(process.as_raw_handle(), INFINITE) };
        }
    }
}

fn worker(name: &str, work: impl FnOnce() + Send + 'static) {
    if let Err(error) = thread::Builder::new().name(name.to_owned()).spawn(work) {
        note(&format!("could not start {name}: {error}"));
    }
}

const START_STEPS: [(&str, &str); 3] = [
    ("catalog.opened", "Checking your data…"),
    ("db.snapshot", "Updating your data…"),
    ("db.migrated", "Opening your Alphas…"),
];

fn report_progress(app: &AppHandle, line: &str) {
    if let Some((_, text)) = START_STEPS.iter().find(|(event, _)| line.contains(event)) {
        status(app, text);
    }
}

fn copy_to_log(
    app: &AppHandle,
    name: &str,
    pipe: Option<impl Read + Send + 'static>,
    done: Sender<()>,
) {
    if let Some(pipe) = pipe {
        let app = app.clone();
        worker(name, move || {
            pump(pipe, log(), |line| report_progress(&app, line));
            drop(done);
        });
    }
}

fn open(app: &AppHandle, url: Url) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or("main window unavailable")?;
    window.navigate(url).map_err(|error| error.to_string())
}

fn show_splash(app: &AppHandle) {
    if let Some(url) = SPLASH.get()
        && let Err(error) = open(app, url.clone())
    {
        note(&format!("could not show the startup screen: {error}"));
    }
}

pub fn remember_splash(url: Url) {
    let _ = SPLASH.set(url);
}

fn navigate(app: &AppHandle, port: u16) -> Result<(), String> {
    let url = Url::parse(&format!("http://127.0.0.1:{port}")).map_err(|error| error.to_string())?;
    open(app, url)
}

fn served_at(body: &Map<String, Value>) -> Option<(String, u16)> {
    let version = text_of(body, "version")?;
    let port = body
        .get("port")
        .and_then(Value::as_u64)
        .and_then(|port| u16::try_from(port).ok())
        .filter(|port| *port != 0);
    Some((version, port.unwrap_or(APP_PORT)))
}

fn await_port() {
    let deadline = Instant::now() + Duration::from_secs(3);
    while TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], APP_PORT))).is_err()
        && Instant::now() < deadline
    {
        thread::sleep(POLL);
    }
}

fn start(app: &AppHandle, slot: &str) -> i32 {
    note(&format!("starting app from slot {slot}"));
    let served = root().join(SERVED_FILE);
    if let Err(error) = patiently(|| fs::remove_file(&served))
        && error.kind() != std::io::ErrorKind::NotFound
    {
        note(&format!("could not clear {SERVED_FILE}: {error}"));
    }
    let mut command = Command::new(venv_pythonw(slot));
    command
        .args(["-m", "alpha_harness"])
        .env(HOME_VARIABLE, root())
        .env(LAUNCHER_VARIABLE, BUILD_VERSION)
        .env(PID_VARIABLE, std::process::id().to_string())
        .env(SHELL_VARIABLE, "tauri")
        .env("PYTHONUTF8", "1")
        .env("PYTHONSAFEPATH", "1")
        .env_remove("PYTHONHOME")
        .env_remove("PYTHONPATH")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = match quiet(&mut command).spawn() {
        Ok(child) => child,
        Err(error) => {
            note(&format!("could not start the app: {error}"));
            return 1;
        }
    };
    #[cfg(windows)]
    if !job::adopt(&child) {
        note("could not tie the app to this program's lifetime");
    }
    let (exited, events) = mpsc::channel();
    copy_to_log(app, "app-stdout", child.stdout.take(), exited.clone());
    copy_to_log(app, "app-stderr", child.stderr.take(), exited.clone());
    let exit = exit_of(&child);
    if let Ok(mut held) = CHILD.lock() {
        if QUITTING.load(Ordering::SeqCst) {
            drop(held);
            let _ = child.kill();
            let _ = child.wait();
            return 0;
        }
        *held = Some(child);
    }
    worker("app-waiter", move || {
        exit();
        let _ = exited.send(());
    });
    let mut wait = POLL;
    let mut ready = false;
    let mut told_slow = false;
    let began = Instant::now();
    let _ = app.emit("startup-slow", "");
    while let Err(RecvTimeoutError::Timeout) = events.recv_timeout(wait) {
        if !ready && !told_slow && began.elapsed() >= SLOW_START {
            let _ = app.emit("startup-slow", SLOW_START_TEXT);
            told_slow = true;
        }
        if !QUITTING.load(Ordering::SeqCst)
            && let Some((version, port)) = served_at(&read_json(&served))
        {
            if !ready && Some(version) == slot_version(slot) {
                prove(slot);
            }
            if !ready {
                let _ = app.emit("startup-slow", "");
            }
            match navigate(app, port) {
                Ok(()) => wait = Duration::MAX,
                Err(error) => {
                    if !ready {
                        note(&format!("could not open the app: {error}"));
                        status(
                            app,
                            &format!(
                                "Retrying the app window. You can also open http://127.0.0.1:{port} in your browser."
                            ),
                        );
                    }
                    wait = Duration::from_secs(3);
                }
            }
            ready = true;
        }
    }
    let _ = app.emit("startup-slow", "");
    let code = reap();
    let _ = events.recv_timeout(DRAIN);
    let _ = fs::remove_file(&served);
    note(&format!("app exited {code}"));
    code
}

fn reap() -> i32 {
    loop {
        let Ok(mut held) = CHILD.lock() else {
            return -1;
        };
        let Some(child) = held.as_mut() else {
            return 0;
        };
        match child.try_wait() {
            Ok(Some(status)) => {
                *held = None;
                return status.code().unwrap_or(-1);
            }
            Ok(None) => {}
            Err(error) => {
                note(&format!("lost track of the app: {error}"));
                *held = None;
                return -1;
            }
        }
        drop(held);
        thread::sleep(POLL);
    }
}

fn ask_to_quit(port: u16) -> std::io::Result<bool> {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(5))?;
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    stream.write_all(
        format!(
            "POST /api/quit HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Harness-Client: 1\r\n\
             Content-Length: 0\r\nConnection: close\r\n\r\n"
        )
        .as_bytes(),
    )?;
    let mut answer = Vec::new();
    Read::by_ref(&mut stream)
        .take(12)
        .read_to_end(&mut answer)?;
    Ok(answer.starts_with(b"HTTP/1.1 2"))
}

fn close_app() {
    let mut deadline = Instant::now() + START_TIMEOUT;
    let mut asked = false;
    loop {
        if CHILD.lock().map_or(true, |held| held.is_none()) {
            return;
        }
        if Instant::now() >= deadline {
            break;
        }
        if !asked
            && let Some((_, port)) = served_at(&read_json(&root().join(SERVED_FILE)))
            && ask_to_quit(port).is_ok_and(|took| took)
        {
            note("asked the app to close");
            asked = true;
            deadline = Instant::now() + QUIT_TIMEOUT;
        }
        thread::sleep(POLL);
    }
    note("the app did not close in time; terminating it");
    if let Ok(mut held) = CHILD.lock()
        && let Some(child) = held.as_mut()
    {
        let _ = child.kill();
    }
}

pub fn quit(app: &AppHandle) {
    if QUITTING.swap(true, Ordering::SeqCst) {
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
    let app = app.clone();
    thread::spawn(move || {
        close_app();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !DONE.load(Ordering::SeqCst) && Instant::now() < deadline {
            thread::sleep(POLL);
        }
        app.exit(0);
    });
}

fn claim() -> bool {
    let file = match OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(root().join(LOCK_FILE))
    {
        Ok(file) => file,
        Err(error) => {
            note(&format!(
                "could not open the lock file, running unguarded: {error}"
            ));
            return true;
        }
    };
    match file.try_lock() {
        Ok(()) => {
            let _ = LOCK.set(file);
            true
        }
        Err(fs::TryLockError::WouldBlock) => false,
        Err(fs::TryLockError::Error(error)) => {
            note(&format!(
                "could not lock the folder, running unguarded: {error}"
            ));
            true
        }
    }
}

fn supervise(app: &AppHandle, uv: &Path) -> i32 {
    let mut restarting = false;
    loop {
        let mut slot = active();
        let running = slot_version(slot);
        let asked = requested();
        let mut wanted = asked
            .clone()
            .or_else(|| running.clone())
            .unwrap_or_else(|| BUILD_VERSION.to_owned());
        let upgrading = asked.is_none() && outgrown(running.as_deref());
        if upgrading {
            note(&format!(
                "this program ({BUILD_VERSION}) is newer than {running:?}; installing it"
            ));
            BUILD_VERSION.clone_into(&mut wanted);
        }

        if running.as_deref() != Some(wanted.as_str()) {
            show_splash(app);
            let target = if running.is_some() { other(slot) } else { slot };
            status(
                app,
                &if running.is_some() {
                    format!("Updating to Alpha Harness {wanted}…")
                } else {
                    format!(
                        "Installing Alpha Harness {wanted}. The first start downloads Python and \
                         the app (about 330 MB), which takes a few minutes."
                    )
                },
            );
            let wheel = requested_wheel(&wanted);
            match install(app, uv, target, &wanted, wheel, requested_digest()) {
                Ok(()) => {
                    activate(target);
                    slot = target;
                    if upgrading {
                        let _ = write_atomic(&root().join(OUTGROWN_FILE), BUILD_VERSION);
                    }
                }
                Err(_) if QUITTING.load(Ordering::SeqCst) => return 0,
                Err(error) => {
                    let Some(running) = running.as_deref() else {
                        fail(
                            app,
                            &format!("Could not install Alpha Harness {wanted}.\n{error}"),
                        );
                        return 1;
                    };
                    note(&format!("install failed, staying on {running}: {error}"));
                    note_failure(&wanted, &error);
                }
            }
        }
        let _ = fs::remove_file(root().join(REQUEST_FILE));
        if QUITTING.load(Ordering::SeqCst) {
            return 0;
        }

        if restarting {
            await_port();
        }
        status(app, "Starting Alpha Harness…");
        let code = start(app, slot);
        restarting = true;
        if QUITTING.load(Ordering::SeqCst) {
            note("closed from the tray");
            return 0;
        }

        if let Some(back) = slot_version(other(slot)).filter(|_| code != 0 && !proven(slot)) {
            let failed = slot_version(slot).unwrap_or_else(|| wanted.clone());
            note(&format!(
                "{failed} exited {code} before it ever served; reverting to {back}"
            ));
            activate(other(slot));
            note_failure(
                &failed,
                &format!(
                    "It closed before it could start (exit code {code}). Alpha Harness went back \
                     to {back}."
                ),
            );
            continue;
        }

        if requested().is_none() {
            if code != 0 {
                fail(
                    app,
                    &format!(
                        "Alpha Harness stopped unexpectedly (exit code {code}).\n\n{}",
                        recent(8)
                    ),
                );
            }
            return code;
        }
        note("update requested; restarting");
    }
}

#[cfg(windows)]
fn windows_too_old() -> Option<String> {
    let version = windows_version::OsVersion::current();
    if version.major >= 10 {
        return None;
    }
    Some(match (version.major, version.minor) {
        (6, 3) => "8.1".to_owned(),
        (6, 2) => "8".to_owned(),
        (6, 1) => "7".to_owned(),
        (major, minor) => format!("{major}.{minor}"),
    })
}

fn run(app: &AppHandle) -> i32 {
    if let Err(error) = fs::create_dir_all(root()) {
        fail(
            app,
            &format!("Could not create {}: {error}", root().display()),
        );
        return 1;
    }
    note(&format!("Alpha Harness {BUILD_VERSION} (desktop)"));
    #[cfg(windows)]
    if let Some(version) = windows_too_old() {
        fail(
            app,
            &format!("Alpha Harness needs Windows 10 or later. This PC runs Windows {version}."),
        );
        return 1;
    }
    let deadline = Instant::now() + CLAIM_WAIT;
    let mut claimed = claim();
    if !claimed {
        status(app, "Waiting for the previous launcher to close…");
    }
    while !claimed && Instant::now() < deadline {
        thread::sleep(POLL);
        claimed = claim();
    }
    if !claimed {
        let message = if SLOTS.into_iter().any(|s| slot_version(s).is_some()) {
            "Alpha Harness is already running from its previous launcher, or an install it began is \
             still finishing. Quit it from its tray icon or the account menu, or wait a minute, \
             then open Alpha Harness again."
        } else {
            "Alpha Harness is still installing from its previous launcher. Wait for it to open, \
             quit it, then open Alpha Harness again."
        };
        fail(app, message);
        return 0;
    }
    if let Ok(exe) = std::env::current_exe()
        && let Err(error) =
            write_atomic(&root().join(DESKTOP_FILE), exe.to_string_lossy().as_bytes())
    {
        note(&format!("could not record where this program is: {error}"));
    }
    #[cfg(target_os = "linux")]
    forget_old_launcher();
    let Some(uv) = find_uv() else {
        fail(
            app,
            "This copy of Alpha Harness is missing its bundled uv. Download it again.",
        );
        return 1;
    };
    supervise(app, &uv)
}

pub fn spawn(app: AppHandle) {
    let started = thread::Builder::new()
        .name("supervisor".into())
        .spawn(move || {
            let code = run(&app);
            DONE.store(true, Ordering::SeqCst);
            app.exit(code);
        });
    if let Err(error) = started {
        note(&format!("could not start the supervisor: {error}"));
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    #[test]
    fn child() {
        let Ok(task) = std::env::var("ALPHA_HARNESS_TEST_CHILD") else {
            return;
        };
        if let Some(lines) = task.strip_prefix("lines ") {
            for number in 0..lines.parse().unwrap() {
                std::io::stdout()
                    .write_all(line('o', number).as_bytes())
                    .unwrap();
                std::io::stderr()
                    .write_all(line('e', number).as_bytes())
                    .unwrap();
            }
        } else {
            thread::sleep(Duration::from_mins(1));
        }
        std::process::exit(0);
    }

    fn line(tag: char, number: usize) -> String {
        format!("{tag} {number:08} {}\n", "x".repeat(number % 97))
    }

    fn run_child(task: &str) -> Child {
        Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "supervisor::tests::child", "--quiet"])
            .env("ALPHA_HARNESS_TEST_CHILD", task)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap()
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("alpha-harness-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn stress(name: &str, lines: usize, limit: u64) -> HashMap<String, (usize, usize)> {
        let dir = scratch(name);
        let path = dir.join(LOG_FILE);
        let log = Mutex::new(Log::new(path.clone(), limit));
        let mut child = run_child(&format!("lines {lines}"));
        let (stdout, stderr) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
        thread::scope(|scope| {
            scope.spawn(|| pump(stdout, &log, |_| {}));
            scope.spawn(|| pump(stderr, &log, |_| {}));
            for number in 0..lines / 10 {
                log.lock().unwrap().append(line('n', number).as_bytes());
            }
        });
        assert!(child.wait().unwrap().success());
        let mut kept = fs::read_to_string(dir.join(format!("{LOG_FILE}.1"))).unwrap();
        kept.push_str(&fs::read_to_string(&path).unwrap());
        fs::remove_dir_all(&dir).unwrap();

        let mut streams = HashMap::<String, (usize, usize)>::new();
        let harness = |text: &&str| text.is_empty() || *text == "running 1 test";
        for text in kept.lines().filter(|text| !harness(text)) {
            let (tag, rest) = text.split_once(' ').expect(text);
            let number = rest.split_once(' ').and_then(|(n, _)| n.parse().ok());
            let number = number.expect(text);
            let tag_char = tag.chars().next().unwrap();
            assert_eq!(format!("{text}\n"), line(tag_char, number), "cut or mixed");
            let (_, next) = streams.entry(tag.to_owned()).or_insert((number, number));
            assert_eq!(number, *next, "lost before {text}");
            *next += 1;
        }
        streams
    }

    #[test]
    fn the_log_starts_afresh_losing_nothing() {
        let streams = stress("log-once", 2000, 160 * 1024);
        assert_eq!(streams["o"], (0, 2000));
        assert_eq!(streams["e"], (0, 2000));
        assert_eq!(streams["n"], (0, 200));
    }

    #[test]
    fn the_log_starts_afresh_many_times_cutting_no_line() {
        let streams = stress("log-many", 40_000, 256 * 1024);
        assert_eq!(streams["o"].1, 40_000);
        assert_eq!(streams["e"].1, 40_000);
        assert!(
            streams["o"].0 > 0 && streams["e"].0 > 0,
            "started afresh only once"
        );
    }

    #[test]
    fn exit_is_seen_and_left_to_reap() {
        let mut child = run_child("sleep");
        let (seen, exited) = mpsc::channel();
        let exit = exit_of(&child);
        thread::spawn(move || {
            exit();
            seen.send(()).unwrap();
        });
        assert!(exited.recv_timeout(Duration::from_millis(300)).is_err());
        child.kill().unwrap();
        exited.recv_timeout(Duration::from_secs(10)).unwrap();
        child.kill().unwrap();
        assert!(!child.wait().unwrap().success());
    }

    #[test]
    fn served_names_the_port_or_means_8000() {
        let dir = scratch("served");
        let served = |text: &str| {
            fs::write(dir.join(SERVED_FILE), text).unwrap();
            served_at(&read_json(&dir.join(SERVED_FILE)))
        };
        let at = |version: &str, port| Some((version.to_owned(), port));
        assert_eq!(
            served(r#"{"version": "2026.11.10", "port": 54321}"#),
            at("2026.11.10", 54321)
        );
        assert_eq!(
            served(r#"{"version": "2026.10.21"}"#),
            at("2026.10.21", 8000)
        );
        assert_eq!(served(r#"{"version": "1", "port": 0}"#), at("1", 8000));
        assert_eq!(served(r#"{"version": "1", "port": 65536}"#), at("1", 8000));
        assert_eq!(served(r#"{"version": "1", "port": "8001"}"#), at("1", 8000));
        assert_eq!(served(r#"{"port": 8001}"#), None);
        assert_eq!(served(r#"{"version": "2026.11"#), None);
        assert_eq!(served(""), None);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_app_may_use_ipc_on_any_local_port() {
        let capability: Value =
            serde_json::from_str(include_str!("../capabilities/app.json")).unwrap();
        let patterns: Vec<tauri::utils::acl::RemoteUrlPattern> = capability["remote"]["urls"]
            .as_array()
            .unwrap()
            .iter()
            .map(|url| url.as_str().unwrap().parse().unwrap())
            .collect();
        let allowed = |url: &str| patterns.iter().any(|p| p.test(&url.parse().unwrap()));
        assert!(allowed("http://127.0.0.1:8000/"));
        assert!(allowed("http://127.0.0.1:54321/tasks?id=7#top"));
        assert!(!allowed("https://127.0.0.1:8000/"));
        assert!(!allowed("http://localhost:8000/"));
        assert!(!allowed("http://127.0.0.2:8000/"));
        assert!(!allowed("http://127.0.0.1.example.com:8000/"));
    }
}
