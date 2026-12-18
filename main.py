"""AdGuard VPN for Decky: a Quick Access panel around the official adguardvpn-cli.

The plugin runs as root (flag "root" in plugin.json) because TUN mode needs it.
The CLI keeps its login and config under $HOME, so every call gets a HOME inside
the plugin's settings directory; that keeps one stable account no matter which
user Decky runs us as.
"""

import asyncio
import functools
import json
import logging
import os
import platform
import pwd
import re
import shutil
import signal
import ssl
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.request

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "py_modules"))
import qr  # noqa: E402

try:
    import decky  # Decky's own module, there only as Decky runs the plugin
except ImportError:
    decky = None

# Decky's per-plugin folders belong to the desktop user. Since 0.8.4 root code only
# reads them once, carefully, to move data from older versions out of them.
SETTINGS_DIR = os.environ.get("DECKY_PLUGIN_SETTINGS_DIR", "/tmp/adguard-vpn-decky")
RUNTIME_DIR = os.environ.get("DECKY_PLUGIN_RUNTIME_DIR", SETTINGS_DIR)

# Everything root code writes, or reads to decide what to do, lives here: on the
# shared home partition (kept across SteamOS updates, unlike the A/B /var), and
# owned by root along the whole path from "/".
DATA_ROOT = "/home/.decky-adguard-vpn"
TRUSTED_UIDS = (0,)  # owners allowed for the folders above DATA_ROOT; tests add their own

RELEASE_API = "https://api.github.com/repos/AdguardTeam/AdGuardVPNCLI/releases/latest"

ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\r")
CONNECTED_RE = re.compile(
    r"Connected to\s+(?P<loc>.+?)\s+in\s+(?P<mode>TUN|SOCKS)\s+mode", re.IGNORECASE
)
# What `status` prints while the VPN is off, and what the CLI prints (exit code
# NOT_LOGGED_IN_RC) for commands that need a login. Output that matches none of
# these and the patterns around them is not taken as off or logged out.
DISCONNECTED_RE = re.compile(r"\bVPN is disconnected\b", re.IGNORECASE)
# The VPN service runs but has no tunnel right now and brings it back by itself
# (CLI v1.8.3: lost connection, waiting for the network, starting). Not a drop.
RECOVERING_RE = re.compile(
    r"\bConnection lost\b|\bWaiting to reconnect\b|\bReconnecting to\b|\bVPN is starting\b", re.IGNORECASE
)
# "..., running on tun0": the service's interface, checked while watching.
INTERFACE_RE = re.compile(r"\brunning on\s+([A-Za-z0-9_-][A-Za-z0-9_.-]{0,14})\b")
LOGGED_OUT_RE = re.compile(r"\bnot logged in\b|\bplease log in\b", re.IGNORECASE)
NOT_LOGGED_IN_RC = 11
EMAIL_RE = re.compile(r"Logged in as\s+(\S+@\S+)", re.IGNORECASE)
TIER_RE = re.compile(r"using the\s+([A-Za-z]+)\s+version", re.IGNORECASE)
VALID_RE = re.compile(r"valid until\s+(\d{4}-\d{2}-\d{2})", re.IGNORECASE)
DEVICE_URL_RE = re.compile(r"https://\S*device_code\S*")
USER_CODE_RE = re.compile(r"user_code=([A-Za-z0-9-]+)")
ANY_URL_RE = re.compile(r"https://\S+")

LICENSE_CACHE_SEC = 120
LOCATIONS_CACHE_SEC = 300
LOGIN_TIMEOUT_SEC = 900

# While the VPN is connected, how often the watch looks whether its service still
# runs, without running the CLI; `status` confirms only when it looks gone.
WATCH_SEC = 10
PROC_DIR = "/proc"
NET_DIR = "/sys/class/net"
# The event that tells the frontend the state changed (src/backend.ts has the same name).
STATE_EVENT = "state_changed"

# Decky routes plugin logging into its own per-session file under ~/homebrew/logs/<plugin>/.
log = logging.getLogger("adguard-vpn")

EMAIL_ANY_RE = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+")
USER_CODE_ANY_RE = re.compile(r"(user_code=)[A-Za-z0-9-]+")
# Polled every couple of seconds while the panel is open; only failures are worth a line.
ROUTINE_COMMANDS = {"status", "license", "list-locations", "--version"}


class PluginError(RuntimeError):
    """A failure the panel can explain in the user's language."""

    def __init__(self, code, detail=""):
        super().__init__(f"{code}: {detail}" if detail else code)
        self.code = code
        self.detail = detail


def make_error(code, detail=""):
    return {"code": code, "detail": str(detail)}


def clean(text):
    return ANSI_RE.sub("", text or "").strip()


def redact(text):
    """Keep the user's account email and one-time login codes out of log files,
    which people may share when asking for help."""
    text = EMAIL_ANY_RE.sub("<email>", text or "")
    return USER_CODE_ANY_RE.sub(r"\1<code>", text)


# --- Root-only storage -------------------------------------------------------

PREFS_MAX_BYTES = 64 * 1024
CLI_DATA_MAX_BYTES = 1024 * 1024
# What moves from an older version's CLI data: settings with the login, and the
# location cache. Never logs, resolv.conf or setup_routes.sh.
CLI_DATA_FILES = ("adguardvpn-cli.conf", "cache_selector.dat", "cache_selector_config.dat")
CLI_MAX_BYTES = 64 * 1024 * 1024
MAX_FAVORITES = 200


def set_data_root(root):
    """Point every stored path at `root` (tests use a temporary folder)."""
    global DATA_ROOT, PREFS_FILE, CACHE_FILE, CLI_DATA, CLI_HOME
    global CLI_DIR, CLI_BIN, CLI_SIG, TMP_DIR
    DATA_ROOT = root
    CLI_DIR = os.path.join(root, "cli")  # the installed CLI and its .sig
    CLI_BIN = os.path.join(CLI_DIR, "adguardvpn-cli")
    CLI_SIG = CLI_BIN + ".sig"
    TMP_DIR = os.path.join(root, "tmp")  # downloads and unpacking during install
    CLI_DATA = os.path.join(root, "cli-data")  # AGVPN_CLI_DATA_PATH
    CLI_HOME = os.path.join(root, "cli-home")  # HOME and working folder; stays empty
    PREFS_FILE = os.path.join(root, "prefs.json")
    CACHE_FILE = os.path.join(root, "cache.json")


set_data_root(DATA_ROOT)


def old_plugin_files():
    """Where versions before 0.8.4 kept the plugin's own files (user-owned folder)."""
    return [os.path.join(SETTINGS_DIR, name)
            for name in ("prefs.json", "prefs.json.tmp", "cache.json", "cache.json.tmp")]


def old_cli_dir():
    """Where versions before 0.8.4 kept the installed CLI (user-owned)."""
    return os.path.join(RUNTIME_DIR, "cli")


def old_cli_home():
    """The CLI's HOME before 0.8.4 (user-owned); its data was under .local/share."""
    return os.path.join(SETTINGS_DIR, "home")


def check_ancestors(path):
    """Every folder above `path` must belong to root and not be writable by others
    (sticky folders such as /tmp aside); otherwise `path` could be renamed away
    and replaced."""
    parent = os.path.dirname(os.path.abspath(path))
    while True:
        st = os.lstat(parent)
        mode = st.st_mode
        if (not stat.S_ISDIR(mode) or st.st_uid not in TRUSTED_UIDS
                or (mode & 0o022 and not mode & stat.S_ISVTX)):
            raise PluginError(
                "run_dir_bad", f"{parent} uid={st.st_uid} mode={oct(stat.S_IMODE(mode))}"
            )
        if parent == os.path.dirname(parent):
            return
        parent = os.path.dirname(parent)


def secure_dir(path, mode=0o700):
    """Make `path` if needed; refuse (never repair) one that is not ours."""
    try:
        os.mkdir(path, mode)
    except FileExistsError:
        pass
    return check_owned(path, True, mode)


def open_user_dir(path, *parts):
    """Open a folder someone else may control, refusing links at every step."""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    fd = os.open(path, flags)
    try:
        for part in parts:
            next_fd = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = next_fd
    except BaseException:
        os.close(fd)
        raise
    return fd


def read_user_file(path, limit, dir_fd=None):
    """Read a file from a folder someone else may control: no links, no FIFOs or
    devices, and at most `limit` bytes."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=dir_fd)
    with os.fdopen(fd, "rb") as f:
        st = os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode):
            raise PluginError("not_regular_file", path)
        if st.st_size > limit:
            raise PluginError("file_too_large", path)
        data = f.read(limit + 1)
    if len(data) > limit:
        raise PluginError("file_too_large", path)
    return data


def write_new_file(path, data, mode):
    """Create `path` afresh: never through a link, never into an existing file."""
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, mode)
    with os.fdopen(fd, "wb") as f:
        f.write(data)
        os.fchmod(f.fileno(), mode)  # whatever the umask was
        f.flush()
        os.fsync(f.fileno())


def write_atomic(path, data, mode=0o600):
    tmp = path + ".tmp"
    write_new_file(tmp, data, mode)
    os.replace(tmp, path)


def remove_private_path(path):
    """Delete a file or a folder tree inside DATA_ROOT or RUN_DIR (root-only
    folders whose parents were checked), never following links out of it.
    Paths in the user's folders go through remove_owned_path instead."""
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return
    if not stat.S_ISDIR(st.st_mode):
        os.unlink(path)  # a link itself, not its target
        return
    if not shutil.rmtree.avoids_symlink_attacks:
        raise PluginError("unsafe_remove", path)
    shutil.rmtree(path)


# --- The desktop user's folders ----------------------------------------------
# Older versions kept data in Decky's per-plugin folders, which belong to the
# desktop user. Root code never deletes there itself: a link anywhere along the
# path could point it at system folders. It checks the path, then deletes as
# the folder's owner, so the worst a swapped path can do is delete what that
# user could delete anyway. Reading there stays root's job: what is read only
# goes into root-only folders after being checked.


def user_owner():
    """(home, uid, gid) of the desktop user that Decky runs for, or None.

    DECKY_USER_HOME comes from Decky (root). /home is root-owned, so the user
    cannot swap the home folder itself; its owner must match the passwd entry."""
    home = os.environ.get("DECKY_USER_HOME", "")
    if not os.path.isabs(home):
        return None
    try:
        st = os.lstat(home)
        entry = pwd.getpwuid(st.st_uid)
    except (OSError, KeyError):
        return None
    if (not stat.S_ISDIR(st.st_mode) or st.st_uid == 0
            or os.path.normpath(entry.pw_dir) != os.path.normpath(home)):
        return None
    return os.path.normpath(home), st.st_uid, entry.pw_gid


def plainly_inside(path, home, uid):
    """True when every folder from `home` down to the one holding `path` is a
    real folder (no link) owned by `uid`. Racy on its own; deleting as the owner
    is what makes a lost race harmless."""
    path = os.path.normpath(path)
    if path == home or os.path.commonpath([home, path]) != home:
        return False
    current = home
    parts = os.path.relpath(os.path.dirname(path), home).split(os.sep)
    for part in [""] + [p for p in parts if p not in ("", ".")]:
        current = os.path.join(current, part) if part else current
        try:
            st = os.lstat(current)
        except OSError:
            return False
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != uid:
            return False
    return True


def readable_old_path(path):
    """Old data is read (as root) only from a path plainly inside the user's folder."""
    owner = user_owner()
    if owner is None or not plainly_inside(path, owner[0], owner[1]):
        log.warning("old data not read, path is not plainly inside the user's folder: %s", path)
        return False
    return True


def run_as_user(args, uid, gid, timeout):
    """Run a system tool as the given user (root drops to it; tests already are it)."""
    switch = {}
    if os.geteuid() == 0:
        switch = {"user": uid, "group": gid, "extra_groups": []}
    elif uid != os.geteuid():
        raise PermissionError("cannot run as another user")
    return subprocess.run(
        args, cwd="/", env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"}, stdin=subprocess.DEVNULL,
        capture_output=True, timeout=timeout, start_new_session=True, **switch,
    )


def remove_owned_path(path):
    """Delete a leftover in the user's folders as that user. Never raises: a
    failure is logged and the caller carries on."""
    owner = user_owner()
    if owner is None:
        log.warning("not removed, desktop user unknown or root: %s", path)
        return False
    home, uid, gid = owner
    if not plainly_inside(path, home, uid):
        log.warning("not removed, path is not plainly inside the user's folder: %s", path)
        return False
    if not os.path.lexists(path):
        return True
    try:
        proc = run_as_user(["/usr/bin/rm", "-rf", "--", path], uid, gid, 60)
    # TypeError/ValueError: subprocess rejecting the user switch (an older Python
    # without user=/group=/extra_groups=, or a value it cannot use).
    except (OSError, subprocess.SubprocessError, TypeError, ValueError) as e:
        log.warning("not removed: %s: %s", path, e)
        return False
    if proc.returncode != 0:
        log.warning("not removed: %s: rm -> %s %s", path, proc.returncode,
                    proc.stderr.decode("utf-8", "replace")[:200])
        return False
    return True


def text_ok(value, limit):
    return isinstance(value, str) and len(value) <= limit and value.isprintable()


def clean_prefs(raw):
    """Keep only well-formed values; anything else falls back to the default."""
    prefs = {"auto_connect": False, "top_bar_icon": True, "location": "", "favorites": []}
    if not isinstance(raw, dict):
        return prefs
    for switch in ("auto_connect", "top_bar_icon"):
        if isinstance(raw.get(switch), bool):
            prefs[switch] = raw[switch]
    if text_ok(raw.get("location"), 80):
        prefs["location"] = raw["location"]
    favorites = raw.get("favorites")
    if isinstance(favorites, list):
        cities = [city for city in favorites if text_ok(city, 80) and city]
        prefs["favorites"] = list(dict.fromkeys(cities))[:MAX_FAVORITES]
    return prefs


def clean_cache(raw):
    if not isinstance(raw, dict):
        return {}
    out = {}
    status, lic = raw.get("status"), raw.get("license")
    if (isinstance(status, dict) and isinstance(status.get("connected"), bool)
            and text_ok(status.get("location", ""), 80) and status.get("mode", "") in ("", "TUN", "SOCKS")):
        out["status"] = {"connected": status["connected"], "location": status.get("location", ""),
                         "mode": status.get("mode", "")}
    if (isinstance(lic, dict) and isinstance(lic.get("logged_in"), bool)
            and all(text_ok(lic.get(k, ""), 254) for k in ("email", "tier", "valid_until"))):
        out["license"] = {k: lic.get(k, "") for k in ("email", "tier", "valid_until")}
        out["license"]["logged_in"] = lic["logged_in"]
    return out


def read_json(path, cleaner):
    try:
        return cleaner(json.loads(read_user_file(path, PREFS_MAX_BYTES)))
    except FileNotFoundError:
        return cleaner(None)
    except (OSError, ValueError, PluginError) as e:
        log.warning("ignored %s: %s", os.path.basename(path), e)
        return cleaner(None)


def save_json(path, data):
    if not state.storage_ok:
        log.warning("not saved, storage unavailable: %s", os.path.basename(path))
        return
    try:
        write_atomic(path, json.dumps(data).encode())
    except OSError as e:
        log.warning("%s not saved: %s", os.path.basename(path), e)


def migrate_plugin_files():
    """Move preferences out of the user-owned settings folder once. The cache is
    not moved: the first refresh rebuilds it."""
    old_prefs = old_plugin_files()[0]
    if (os.path.lexists(old_prefs) and not os.path.lexists(PREFS_FILE)
            and readable_old_path(old_prefs)):
        try:
            prefs = clean_prefs(json.loads(read_user_file(old_prefs, PREFS_MAX_BYTES)))
            write_atomic(PREFS_FILE, json.dumps(prefs).encode())
            log.info("moved plugin preferences")
        except (OSError, ValueError, PluginError) as e:
            log.warning("old preferences not moved, starting from defaults: %s", e)
    for path in old_plugin_files():
        remove_owned_path(path)


def migrate_cli_data():
    """Move the login and settings out of the old user-owned CLI data folder once.
    If that fails the CLI starts logged out; logging in again fixes it."""
    old_home = old_cli_home()
    if not os.path.lexists(old_home):
        return
    if (not os.path.lexists(os.path.join(CLI_DATA, CLI_DATA_FILES[0]))
            and readable_old_path(old_home)):
        try:
            fd = open_user_dir(old_home, ".local", "share", "adguardvpn-cli")
        except OSError as e:
            log.warning("old CLI data not moved: %s", e)
        else:
            try:
                for name in CLI_DATA_FILES:
                    try:
                        data = read_user_file(name, CLI_DATA_MAX_BYTES, dir_fd=fd)
                    except FileNotFoundError:
                        continue
                    except (OSError, PluginError) as e:
                        log.warning("old CLI file not moved: %s: %s", name, e)
                        continue
                    write_atomic(os.path.join(CLI_DATA, name), data)
                    log.info("moved CLI file %s", name)
            finally:
                os.close(fd)
    remove_owned_path(old_home)


def store_cli(binary, signature):
    """Put a CLI and its signature into CLI_DIR, checked there before it replaces
    the installed one."""
    staged = CLI_DIR + ".new"
    remove_private_path(staged)
    secure_dir(staged)
    write_new_file(os.path.join(staged, "adguardvpn-cli"), binary, 0o700)
    write_new_file(os.path.join(staged, "adguardvpn-cli.sig"), signature, 0o600)
    verify_signature(os.path.join(staged, "adguardvpn-cli"), os.path.join(staged, "adguardvpn-cli.sig"))
    return staged


def replace_cli_dir(staged):
    remove_private_path(CLI_DIR)
    os.replace(staged, CLI_DIR)


def migrate_cli_store():
    """Move the installed CLI out of the old user-owned folder once: only the
    binary and its .sig, checked again in the new place. If that fails the panel
    shows "not installed" and installing again fixes it."""
    old_dir = old_cli_dir()
    if not os.path.lexists(old_dir):
        return
    if not os.path.lexists(CLI_BIN) and readable_old_path(old_dir):
        try:
            fd = open_user_dir(old_dir)
            try:
                binary = read_user_file("adguardvpn-cli", CLI_MAX_BYTES, dir_fd=fd)
                signature = read_user_file("adguardvpn-cli.sig", PREFS_MAX_BYTES, dir_fd=fd)
            finally:
                os.close(fd)
            replace_cli_dir(store_cli(binary, signature))
            log.info("moved the installed CLI")
        except (OSError, PluginError) as e:
            remove_private_path(CLI_DIR + ".new")
            log.warning("installed CLI not moved, install it again: %s", e)
    for path in (old_dir, old_dir + ".new"):
        remove_owned_path(path)


def prepare_storage_blocking():
    """Check (or make) the root-only folders, then move data from older versions."""
    state.storage_ok = False
    check_ancestors(DATA_ROOT)
    secure_dir(DATA_ROOT)
    secure_dir(CLI_DATA)
    secure_dir(CLI_HOME)
    remove_private_path(TMP_DIR)  # leftovers of an interrupted install
    secure_dir(TMP_DIR)
    migrate_plugin_files()
    migrate_cli_data()
    migrate_cli_store()
    state.storage_ok = True


def remove_cli_files_blocking():
    """Uninstall: the installed CLI, its login, settings and logs, install
    leftovers, and anything older versions left in the user-owned folders.
    The plugin's own preferences (favorites, auto-connect) stay."""
    for path in (CLI_DIR, CLI_DIR + ".new"):
        remove_private_path(path)
    for path in (CLI_DATA, CLI_HOME, TMP_DIR):
        remove_private_path(path)
        secure_dir(path)
    for path in (old_cli_dir(), old_cli_dir() + ".new", old_cli_home(), *old_plugin_files()):
        remove_owned_path(path)


def load_prefs():
    return read_json(PREFS_FILE, clean_prefs)


REFRESH_MIN_SEC = 1.5


def load_cache():
    """Last known account and connection, so the panel has something to show
    before the first CLI calls come back."""
    return read_json(CACHE_FILE, clean_cache)


def save_cache():
    save_json(CACHE_FILE, {"status": state.status, "license": state.license})


def busy_now(during_login=False):
    """What is running that new work must not overlap, or "". A login (up to
    LOGIN_TIMEOUT_SEC) counts too, unless the caller ends it itself."""
    if state.busy:
        return state.busy
    if state.lock.locked():
        return "locked"
    if state.login["active"] and not during_login:
        return "login"
    return ""


def claim(work, during_login=False):
    """Start `work` (shown in the panel as state.busy) if nothing else runs, else
    refuse it at once: the caller returns the current state without waiting.
    Changing the CLI's files or the VPN's state happens one piece of work at a
    time, under state.lock, between claim and finish_work. No await between the
    check and setting busy, so nothing gets in between."""
    running = busy_now(during_login)
    if running:
        log.info("refused %s: %s in progress", work, running)
        return False
    state.busy = work
    state.work_seq += 1
    return True


def finish_work():
    state.busy = ""
    state.work_seq += 1


def stale(seq):
    """True when work started or ended since a background read took `seq`."""
    return seq is not None and seq != state.work_seq


async def refresh_all():
    seq = state.work_seq
    try:
        if not os.path.isfile(CLI_BIN):
            return
        if not state.version:
            await refresh_version()
        await refresh_status(seq)
        await refresh_license(seq=seq)
        state.ready = True
        save_cache()
    except Exception:
        log.exception("refresh failed")
    finally:
        state.refreshed_at = time.monotonic()
        state.refreshing = None


def request_refresh():
    """Start a background refresh unless one is running or one just finished."""
    if state.refreshing or state.busy:
        return
    if time.monotonic() - state.refreshed_at < REFRESH_MIN_SEC:
        return
    state.refreshing = spawn(refresh_all())


def save_prefs():
    save_json(PREFS_FILE, state.prefs)


def cli_env():
    env = dict(os.environ)
    env.update(
        # Both root-only: the CLI keeps its login, settings and logs in the data
        # folder; HOME is only there so nothing falls back to the user's folders.
        AGVPN_CLI_DATA_PATH=CLI_DATA,
        HOME=CLI_HOME,
        LANG="C.UTF-8",
        LC_ALL="C.UTF-8",
        TERM="dumb",
        NO_COLOR="1",
        # Only root-owned system folders: the CLI looks up helpers such as `ip` on PATH.
        PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    )
    # Decky's environment can carry its bundled library paths; the CLI wants the system's.
    env.pop("LD_LIBRARY_PATH", None)
    for path in CA_BUNDLES:
        if os.path.isfile(path):
            env.setdefault("SSL_CERT_FILE", path)
            break
    return env


async def run_cli(*args, timeout=30, log_output=True):
    """Run the CLI to completion and return (exit code, cleaned output)."""
    if not os.path.isfile(CLI_BIN):
        return 127, "adguardvpn-cli is not installed"
    try:
        cli = await checked_cli()
    except PluginError as e:
        state.error = make_error(e.code, e.detail)
        return 126, str(e)
    proc = await asyncio.create_subprocess_exec(
        cli,
        *args,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT,
        env=cli_env(),
        cwd=CLI_HOME,
        # `connect` forks the VPN service; keep it out of Decky's process group
        # so reloading the plugin does not take the tunnel down with it.
        start_new_session=True,
    )
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), timeout)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        return 124, f"timed out after {timeout}s: {' '.join(args)}"
    text = clean(out.decode("utf-8", "replace"))
    routine = args and args[0] in ROUTINE_COMMANDS and proc.returncode == 0
    shown = redact(text[:500]) if log_output else "(output not logged)"
    log.log(logging.DEBUG if routine else logging.INFO,
            "cli %s -> %s: %s", " ".join(args), proc.returncode, shown)
    return proc.returncode, text


class State:
    def __init__(self):
        self.prefs = clean_prefs(None)  # read in Plugin._main once storage is checked
        self.storage_ok = False  # DATA_ROOT passed its checks
        self.busy = ""  # what the backend is doing right now, shown in the panel
        self.error = ""
        self.version = ""
        self.status = {"connected": False, "location": "", "mode": ""}
        self.license = {"logged_in": False, "email": "", "tier": "", "valid_until": ""}
        self.license_at = 0.0
        self.locations = []
        self.locations_at = 0.0
        self.login = {"active": False, "url": "", "code": "", "output": "", "qr": []}
        self.login_proc = None
        self.update = {"latest": "", "available": False, "checked": False}
        self.update_at = None  # monotonic time of the last successful check; None = never
        self.update_tried_at = None
        self.update_checking = None
        self.ready = False  # True once a background refresh has finished
        self.unknown_output = set()  # commands whose last output matched no known form; logged once each
        self.cli_verified = False  # the root-only copy under RUN_DIR passed the signature check
        self.cli_ident = None  # (dev, inode) of that copy when it was checked
        self.cli_failed = None  # stored files that failed the check; not retried until they change
        self.cli_blocked = ""  # error code while running the CLI is refused; the panel shows only the fix
        self.cli_version = ""  # `--version` of the checked copy, read when it was made
        self.settings_ok = False  # enforce_cli_settings found or restored every default
        self.refreshing = None
        self.refreshed_at = 0.0
        # Counts work (claim/finish_work) starting and ending. A background read that
        # began under another count is older than that work, and is dropped.
        self.work_seq = 0
        # Set by a `status` read in this run that said connected (not the cache):
        # only a connection seen live can drop. Cleared when it says disconnected.
        self.seen_connected = False
        self.interface = ""  # the service's interface from that read
        self.drops = 0  # connections lost while no work ran; the frontend toasts each
        self.watch = None  # watch_task while connected
        self.tasks = set()
        self.lock = asyncio.Lock()


state = State()


def spawn(coro):
    task = asyncio.create_task(coro)
    state.tasks.add(task)
    task.add_done_callback(state.tasks.discard)
    return task


VERSION_RE = re.compile(r"(\d+)\.(\d+)\.(\d+)")
UPDATE_CHECK_SEC = 6 * 3600
UPDATE_RETRY_SEC = 30 * 60  # after a failed check (offline, rate limit)


def version_tuple(text):
    match = VERSION_RE.search(text or "")
    return tuple(int(x) for x in match.groups()) if match else None


async def refresh_version():
    """The version of the checked copy that runs, read from it when it was made;
    no file anyone else could edit is involved."""
    if not os.path.isfile(CLI_BIN):
        state.version = ""
        return
    if not state.cli_verified:
        try:
            await checked_cli()
        except PluginError:
            pass
    state.version = state.cli_version if state.cli_verified else ""


def read_cli_version(binary):
    try:
        proc = subprocess.run(
            [binary, "--version"], capture_output=True, timeout=10, env=cli_env(), cwd=CLI_HOME,
            stdin=subprocess.DEVNULL, start_new_session=True,
        )
    except (OSError, subprocess.SubprocessError) as e:
        log.warning("cli version not read: %s", e)
        return ""
    found = VERSION_RE.search(clean(proc.stdout.decode("utf-8", "replace"))) if proc.returncode == 0 else None
    return f"v{found.group(0)}" if found else ""


def latest_release():
    return json.loads(fetch(RELEASE_API))


async def check_update(force=False, seq=None):
    if not force and state.update_at is not None and time.monotonic() - state.update_at < UPDATE_CHECK_SEC:
        return
    release = await asyncio.to_thread(latest_release)
    if stale(seq):
        return  # an install or update ran meanwhile and set what it installed
    latest = release.get("tag_name", "")
    current = version_tuple(state.version)
    newest = version_tuple(latest)
    state.update = {
        "latest": latest,
        # Unknown installed version counts as outdated so the user can still refresh it.
        "available": bool(newest) and (current is None or newest > current),
        "checked": True,
    }
    state.update_at = time.monotonic()
    log.info("update check: installed=%s latest=%s", state.version, latest)


async def quiet_update_check():
    try:
        await check_update(seq=state.work_seq)
    except Exception as e:
        log.info("update check failed: %s", e)
    finally:
        state.update_checking = None


def request_update_check():
    """Check for a new CLI in the background when the last check is over
    UPDATE_CHECK_SEC old. Runs at load and whenever the panel asks for state."""
    if state.update_checking or state.busy or not state.version:
        return
    now = time.monotonic()
    if state.update_at is not None and now - state.update_at < UPDATE_CHECK_SEC:
        return
    if state.update_tried_at is not None and now - state.update_tried_at < UPDATE_RETRY_SEC:
        return
    state.update_tried_at = now
    state.update_checking = spawn(quiet_update_check())


KEEP = "keep"  # parse_status: known output that leaves the state as it was


def parse_status(rc, out):
    """The VPN's state from `status`, or None when it says neither: output in no
    known form, or a failed run (a timeout, an error). Only the CLI saying so is
    disconnected, so a failed run is no drop. KEEP while the service is bringing
    its tunnel back by itself."""
    if rc == 0 and RECOVERING_RE.search(out):
        return KEEP
    match = CONNECTED_RE.search(" ".join(out.split()))
    if match:
        return {"connected": True, "location": match.group("loc"), "mode": match.group("mode").upper()}
    if rc == NOT_LOGGED_IN_RC or DISCONNECTED_RE.search(out) or LOGGED_OUT_RE.search(out):
        return {"connected": False, "location": "", "mode": ""}
    return None


def parse_license(rc, out):
    """The account from `license`, or None when it says neither: output in no
    known form, or a failed run (no network, a timeout). Only the CLI saying so
    (exit code NOT_LOGGED_IN_RC or its words) is a logout."""
    email = EMAIL_RE.search(out)
    logged_out = rc == NOT_LOGGED_IN_RC or bool(LOGGED_OUT_RE.search(out))
    logged_in = bool(email) and not logged_out
    if not logged_in and not logged_out:
        return None
    tier = TIER_RE.search(out)
    valid = VALID_RE.search(out)
    return {
        "logged_in": logged_in,
        "email": email.group(1) if email else "",
        "tier": tier.group(1).upper() if tier else "",
        "valid_until": valid.group(1) if valid else "",
    }


def note_output(command, recognized, out):
    """Keep track of commands whose output matched no known form. The first such
    output is logged (redacted); a recognized one makes the next log again."""
    if recognized:
        state.unknown_output.discard(command)
        return
    if command not in state.unknown_output:
        log.warning("unrecognized %s output, keeping the last state: %s", command, redact(out[:200]))
    state.unknown_output.add(command)


async def refresh_status(seq=None):
    rc, out = await run_cli("status", timeout=15)
    if state.cli_blocked:
        return  # nothing was run: keep what we knew instead of showing "disconnected"
    if stale(seq):
        return  # read before a connect, disconnect or update that has changed it since
    parsed = parse_status(rc, out)
    if parsed is not None or rc == 0:
        note_output("status", parsed is not None, out)  # a failed run is not unknown output
    if parsed is None or parsed is KEEP:
        return
    was = state.status["connected"]
    state.status = parsed
    if parsed["connected"]:
        interface = INTERFACE_RE.search(out)
        state.interface = interface.group(1) if interface else ""
        state.seen_connected = True
        start_watch()
    else:
        # Work that disconnects (the user, an update, removing the CLI, logging
        # out) runs as busy; a connection the cache only remembers cannot drop.
        if was and state.seen_connected and not busy_now():
            state.drops += 1
            log.warning("VPN connection lost")
            # Found with the panel closed, nothing else would save it before a restart.
            save_cache()
        state.seen_connected = False
        state.interface = ""
    if was != parsed["connected"]:
        publish()


def read_pid(path):
    """The number in a small pid file, without following a link; None otherwise."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return None
        text = os.read(fd, 32).decode("ascii", "replace").strip()
    except OSError:
        return None
    finally:
        os.close(fd)
    return int(text) if text.isdigit() and 0 < int(text) < 2 ** 22 else None


def service_running():
    """Whether the VPN service still runs, without running the CLI: the process in
    its vpn.pid runs the plugin's checked copy (also when that file was replaced
    since, by an update or a reload), and its interface exists."""
    pid = read_pid(os.path.join(CLI_DATA, "vpn.pid"))
    if pid is None:
        return False
    try:
        exe = os.readlink(os.path.join(PROC_DIR, str(pid), "exe"))
    except OSError:
        return False
    binary = run_paths()[0]
    if exe not in (binary, binary + " (deleted)"):
        return False
    return not state.interface or os.path.isdir(os.path.join(NET_DIR, state.interface))


def start_watch():
    if state.watch is None or state.watch.done():
        state.watch = spawn(watch_task())


async def watch_task():
    """Runs only while the VPN is connected: looks every WATCH_SEC whether its
    service still runs, and when it looks gone asks `status`, which counts a drop
    (refresh_status). Ends once the state says disconnected, for whatever reason."""
    log.info("watching the VPN connection")
    try:
        while True:
            await asyncio.sleep(WATCH_SEC)
            if busy_now():
                continue  # the work decides the state; look again after it
            if not state.status["connected"]:
                break
            if not service_running():
                await refresh_status(state.work_seq)
                if not state.status["connected"]:
                    break
    finally:
        log.info("stopped watching the VPN connection")


_last_seq = 0
# Changes each time the backend starts, so the frontend knows its drop count began at 0 again.
BOOT_ID = os.urandom(8).hex()


def next_seq():
    """A number that only grows, also across a restart of the backend, so the
    frontend can drop a state older than one it has seen."""
    global _last_seq
    _last_seq = max(_last_seq + 1, time.monotonic_ns() // 1000)
    return _last_seq


def events_sent():
    """Whether state changes are sent as events: only with Decky's emit."""
    return getattr(decky, "emit", None) is not None


def watch_state():
    """What a state event carries: the connection and the drop count, nothing about
    the account or a login. Decky may log an event it could not deliver,
    arguments and all, and the logs promise no email or login code."""
    return {
        "seq": next_seq(),
        "events": events_sent(),
        "boot": BOOT_ID,
        "drops": state.drops,
        "installed": os.path.isfile(CLI_BIN),
        "status": dict(state.status),
    }


_publishing = set()  # emit tasks still running, so they are not collected


def published(task):
    _publishing.discard(task)
    if not task.cancelled() and task.exception() is not None:
        log.warning("could not send the state event: %s", task.exception())


def publish():
    """Send the state as it is now, without waiting; a failure only logs."""
    if not events_sent():
        return
    try:
        task = asyncio.get_running_loop().create_task(decky.emit(STATE_EVENT, watch_state()))
    except Exception as error:
        log.warning("could not send the state event: %s", error)
        return
    _publishing.add(task)
    task.add_done_callback(published)


async def refresh_license(force=False, seq=None):
    if not force and time.monotonic() - state.license_at < LICENSE_CACHE_SEC:
        return
    rc, out = await run_cli("license", timeout=30)
    if state.cli_blocked:
        return  # nothing was run: an unknown login is not a logout
    if stale(seq):
        return  # read before a login change that has happened since
    parsed = parse_license(rc, out)
    if parsed is not None or rc == 0:
        note_output("license", parsed is not None, out)  # a failed run is not unknown output
    if parsed is not None:
        state.license = parsed
    # A network hiccup keeps the account shown; retry sooner next time.
    state.license_at = time.monotonic() if rc == 0 else time.monotonic() - LICENSE_CACHE_SEC + 15


def parse_locations(out):
    found = []
    for line in out.splitlines():
        cols = re.split(r"\s{2,}", line.strip())
        if len(cols) < 3:
            continue
        iso = cols[0].upper()
        if len(iso) != 2 or not iso.isalpha() or iso == "IS":
            continue
        ping = None
        if len(cols) >= 4:
            digits = re.findall(r"\d+", cols[3])
            ping = int(digits[0]) if digits else None
        found.append({"iso": iso, "country": cols[1], "city": cols[2], "ping": ping})
    return found


async def connect_vpn(location):
    args = ["connect", "-y"]
    args += ["-l", location] if location else ["-f"]
    rc, out = await run_cli(*args, timeout=90)
    await refresh_status()
    if not state.status["connected"]:
        state.error = make_error("connect_failed", out.splitlines()[-1] if out else f"code {rc}")
    return state.status["connected"]


def pick_asset(assets):
    arch = {"x86_64": "x86_64", "amd64": "x86_64", "aarch64": "aarch64", "arm64": "aarch64"}
    want = f"linux-{arch.get(platform.machine().lower(), platform.machine().lower())}.tar.gz"
    for asset in assets:
        if asset["name"].endswith(want):
            return asset
    raise PluginError("arch_unsupported", platform.machine())


CA_BUNDLES = (
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/ca-certificates/extracted/tls-ca-bundle.pem",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/cert.pem",
)


def tls_context():
    """Decky's bundled Python does not know where SteamOS keeps its CA certificates."""
    for path in CA_BUNDLES:
        if os.path.isfile(path):
            return ssl.create_default_context(cafile=path)
    return ssl.create_default_context()


def fetch(url, dest=None):
    req = urllib.request.Request(url, headers={"User-Agent": "decky-adguard-vpn"})
    with urllib.request.urlopen(req, timeout=60, context=tls_context()) as resp:
        if dest is None:
            return resp.read()
        with open(dest, "wb") as f:
            shutil.copyfileobj(resp, f)


# AdGuard's release signing key, as published in the AdGuardVPNCLI README
# ("Verify Releases"). The key itself ships with the plugin in keys/adguard.gpg.
ADGUARD_KEY_FPR = "28645AC9776EC4C00BCE2AFC0FE641E7235E2EC6"
ADGUARD_KEYRING = os.path.join(os.path.dirname(os.path.abspath(__file__)), "keys", "adguard.gpg")
GPGV_PATHS = ("/usr/bin/gpgv", "/bin/gpgv")


# gpgv's status lines that mean a signature was checked against a key in the
# keyring, good or bad.
CHECKED_SIG = ("BADSIG", "VALIDSIG", "EXPKEYSIG", "REVKEYSIG", "GOODSIG")
ERRSIG_NO_PUBKEY = "9"  # ERRSIG <keyid> <pkalgo> <hashalgo> <class> <time> <rc> <fpr>


def signature_failure(status):
    """The error code for a signature gpgv did not accept, from its status
    output. Only names why; whether it is accepted is decided before this.
    `sig_unknown_key`: signed by a key not in the keyring (AdGuard may have
    changed its key); anything else is `sig_invalid`."""
    words = [line.split()[1:] for line in status.splitlines() if line.startswith("[GNUPG:] ")]
    if any(w and w[0] in CHECKED_SIG for w in words):
        return "sig_invalid"
    unknown = any(
        w and (w[0] == "NO_PUBKEY" or (w[0] == "ERRSIG" and len(w) > 6 and w[6] == ERRSIG_NO_PUBKEY))
        for w in words
    )
    return "sig_unknown_key" if unknown else "sig_invalid"


def verify_signature(binary, signature):
    """Raise unless `signature` is a good signature of `binary` by AdGuard's key.
    gpgv only trusts the keyring it is given, so no system keys are involved."""
    gpgv = next((p for p in GPGV_PATHS if os.path.isfile(p)), None) or shutil.which("gpgv")
    if not gpgv:
        raise PluginError("gpgv_missing")
    if not os.path.isfile(ADGUARD_KEYRING):
        raise PluginError("key_missing")
    if not os.path.isfile(signature):
        raise PluginError("sig_missing")
    with tempfile.TemporaryDirectory() as gnupg_home:
        env = {k: v for k, v in os.environ.items() if k != "LD_LIBRARY_PATH"}
        env.update(GNUPGHOME=gnupg_home, LANG="C", LC_ALL="C")
        proc = subprocess.run(
            [gpgv, "--status-fd", "1", "--keyring", ADGUARD_KEYRING, signature, binary],
            capture_output=True, text=True, timeout=60, env=env,
        )
    # VALIDSIG <signing key fpr> <date> ... <primary key fpr>
    valid = [
        line.split() for line in proc.stdout.splitlines() if line.startswith("[GNUPG:] VALIDSIG ")
    ]
    if proc.returncode != 0 or not any(fields[-1] == ADGUARD_KEY_FPR for fields in valid):
        log.error("signature check failed rc=%s\n%s\n%s", proc.returncode, proc.stdout, proc.stderr)
        raise PluginError(signature_failure(proc.stdout))
    log.info("signature ok: %s", binary)


# The CLI runs as root. The plugin only ever runs a copy in a root-only folder
# under /run, checked against AdGuard's signature after copying: once it passed,
# nobody but root can change it. Since 0.8.4 the installed CLI (CLI_DIR) is
# root-only too; the copy keeps the check right next to the run anyway.
RUN_DIR = "/run/decky-adguard-vpn"
RUN_OWNER = 0  # root; tests run as a normal user and change this
RUN_NAME = "adguardvpn-cli"
stage_lock = threading.Lock()


def run_paths():
    binary = os.path.join(RUN_DIR, RUN_NAME)
    return binary, binary + ".sig"


def check_owned(path, is_dir, mode):
    """Raise unless `path` itself (not a link) is a folder/regular file owned by
    RUN_OWNER with exactly `mode`."""
    st = os.lstat(path)
    right_kind = stat.S_ISDIR(st.st_mode) if is_dir else stat.S_ISREG(st.st_mode)
    if not right_kind or st.st_uid != RUN_OWNER or stat.S_IMODE(st.st_mode) != mode:
        raise PluginError(
            "run_dir_bad", f"{path} uid={st.st_uid} mode={oct(stat.S_IMODE(st.st_mode))}"
        )
    return st


def secure_run_dir():
    # Someone else may have made it first: never use it then.
    secure_dir(RUN_DIR)


def copy_into_run_dir(src, dst, mode):
    """Copy `src` (in the user's folder) to a new file `dst` in RUN_DIR."""
    try:
        data = read_user_file(src, CLI_MAX_BYTES)
    except OSError as e:
        raise PluginError("sig_missing" if src.endswith(".sig") else "cli_missing", e)
    write_new_file(dst, data, mode)


def stored_ident():
    """Identity of the stored files, to notice when they change after a failed check."""
    out = []
    for path in (CLI_BIN, CLI_SIG):
        try:
            st = os.lstat(path)
            out.append((st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns))
        except OSError:
            out.append(None)
    return tuple(out)


def remove_run_copy():
    with stage_lock:
        state.cli_verified = False
        state.cli_ident = None
        state.cli_failed = None
        state.cli_blocked = ""
        try:
            check_owned(RUN_DIR, True, 0o700)
        except (OSError, PluginError):
            return  # missing, or not ours to touch
        for path in run_paths():
            try:
                os.unlink(path)
            except FileNotFoundError:
                pass


def stage_cli_blocking(force=False):
    """Copy the stored CLI and its signature into RUN_DIR, check the copies with
    gpgv, and only then move them into place. os.replace leaves a running VPN
    service on its old file. On failure no copy is left to run."""
    with stage_lock:
        binary, signature = run_paths()
        if not force and state.cli_verified and os.path.lexists(binary):
            return
        state.cli_verified = False
        state.cli_ident = None
        ident = stored_ident()
        secure_run_dir()
        new_bin, new_sig = binary + ".new", signature + ".new"
        try:
            copy_into_run_dir(CLI_BIN, new_bin, 0o500)
            copy_into_run_dir(CLI_SIG, new_sig, 0o400)
            verify_signature(new_bin, new_sig)
            check_owned(new_bin, False, 0o500)
            check_owned(new_sig, False, 0o400)
            os.replace(new_sig, signature)
            os.replace(new_bin, binary)
            st = check_owned(binary, False, 0o500)
        except Exception as e:
            for path in (new_bin, new_sig, binary, signature):
                try:
                    os.unlink(path)
                except FileNotFoundError:
                    pass
            log.error("cli copy refused: %s", e)
            if isinstance(e, PluginError) and e.code == "run_dir_bad":
                raise
            error = PluginError("cli_unverified", getattr(e, "code", type(e).__name__))
            state.cli_failed = (ident, error.detail)
            raise error from e
        state.cli_ident = (st.st_dev, st.st_ino)
        state.cli_failed = None
        state.cli_blocked = ""
        state.cli_verified = True
        state.cli_version = read_cli_version(binary)
        log.info("cli copy ready: %s %s", binary, state.cli_version)


async def checked_cli():
    """Path of the checked root-only copy to run; makes it when it is missing.
    Raises PluginError instead of ever running something unchecked."""
    try:
        binary = await find_checked_cli()
    except PluginError as e:
        state.cli_blocked = e.code
        raise
    state.cli_blocked = ""
    return binary


async def find_checked_cli():
    if not state.storage_ok:
        raise PluginError("run_dir_bad", DATA_ROOT)
    binary, _ = run_paths()
    if not (state.cli_verified and os.path.lexists(binary)):
        if state.cli_failed and state.cli_failed[0] == stored_ident():
            # Same files that failed already; do not run gpgv on every poll.
            raise PluginError("cli_unverified", state.cli_failed[1])
        await asyncio.to_thread(stage_cli_blocking, True)
    check_owned(RUN_DIR, True, 0o700)
    st = check_owned(binary, False, 0o500)
    if (st.st_dev, st.st_ino) != state.cli_ident:
        state.cli_verified = False
        raise PluginError("cli_unverified", "copy changed")
    return binary


def install_cli_blocking():
    release = latest_release()
    asset = pick_asset(release["assets"])
    secure_dir(TMP_DIR)
    with tempfile.TemporaryDirectory(dir=TMP_DIR) as tmp:
        archive = os.path.join(tmp, asset["name"])
        fetch(asset["browser_download_url"], archive)
        unpack = os.path.join(tmp, "unpack")
        with tarfile.open(archive) as tar:
            try:
                tar.extractall(unpack, filter="data")
            except TypeError:  # Python without extraction filters
                for member in tar.getmembers():
                    if member.name.startswith("/") or ".." in member.name.split("/"):
                        raise PluginError("archive_bad_path", member.name)
                    if not (member.isfile() or member.isdir()):
                        raise PluginError("archive_bad_entry", member.name)
                tar.extractall(unpack)
        binary = None
        for root, _, files in os.walk(unpack):
            if "adguardvpn-cli" in files:
                binary = root
                break
        if not binary:
            raise PluginError("archive_no_cli")
        # This binary will run as root: store_cli refuses it unless AdGuard's own
        # key signed it. Only the binary and its .sig are kept.
        staged = store_cli(
            read_user_file(os.path.join(binary, "adguardvpn-cli"), CLI_MAX_BYTES),
            read_user_file(os.path.join(binary, "adguardvpn-cli.sig"), PREFS_MAX_BYTES),
        )
        replace_cli_dir(staged)
    # What runs is a fresh copy under RUN_DIR, checked again after copying.
    stage_cli_blocking(force=True)
    return release["tag_name"]


async def install_task(updating=False):
    """Runs after install_cli or update_cli claimed the work, and finishes it."""
    async with state.lock:
        await install_locked(updating)


async def install_locked(updating):
    reconnect = False
    try:
        if updating:
            # The running VPN service is the old binary; stop it so the new one takes over.
            await refresh_status()
            reconnect = state.status["connected"]
            if reconnect:
                await run_cli("disconnect", timeout=30)
        tag = await asyncio.to_thread(install_cli_blocking)
        log.info("installed adguardvpn-cli %s", tag)
        # Crash reports and hints only add noise to non-interactive output.
        await run_cli("config", "set-crash-reporting", "off")
        await run_cli("config", "set-show-hints", "off")
        await refresh_version()
        state.update = {"latest": tag, "available": False, "checked": True}
        state.update_at = time.monotonic()
        await refresh_license(force=True)
    except PluginError as e:
        log.exception("install refused")
        state.error = make_error(e.code, e.detail)
    except Exception as e:
        log.exception("install failed")
        state.error = make_error("update_failed" if updating else "install_failed", e)
    finally:
        try:
            if reconnect:
                state.busy = "reconnecting"
                await connect_vpn(state.prefs["location"])
        finally:
            finish_work()


async def login_task():
    """`adguardvpn-cli login` without a terminal prints a device-code URL and then
    waits until the browser side is finished."""
    state.login = {"active": True, "url": "", "code": "", "output": "", "qr": []}
    try:
        cli = await checked_cli()
        proc = await asyncio.create_subprocess_exec(
            cli,
            "login",
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
            env=cli_env(),
            cwd=CLI_HOME,
            start_new_session=True,
        )
        state.login_proc = proc
        lines = []

        async def read_output():
            while True:
                chunk = await proc.stdout.read(1024)
                if not chunk:
                    return
                text = clean(chunk.decode("utf-8", "replace"))
                lines.append(text)
                joined = "\n".join(lines)
                state.login["output"] = joined[-1500:]
                if not state.login["url"]:
                    url = DEVICE_URL_RE.search(joined) or ANY_URL_RE.search(joined)
                    if url:
                        state.login["url"] = url.group(0).rstrip(".,)")
                        code = USER_CODE_RE.search(state.login["url"])
                        state.login["code"] = code.group(1) if code else ""
                        try:
                            state.login["qr"] = qr.encode_rows(state.login["url"])
                        except ValueError:
                            log.info("login link too long for a QR code")
                # Older builds ask how to log in; "b" picks the browser link.
                if re.search(r"\bb\s*-\s*Open link", text, re.IGNORECASE):
                    proc.stdin.write(b"b\n")
                    await proc.stdin.drain()

        await asyncio.wait_for(read_output(), LOGIN_TIMEOUT_SEC)
        rc = await proc.wait()
        log.info("login exited %s: %s", rc, redact(state.login["output"][-500:]))
        if rc != 0 and proc.returncode != -signal.SIGTERM:
            state.error = make_error("login_failed", lines[-1] if lines else f"code {rc}")
    except PluginError as e:
        state.error = make_error(e.code, e.detail)
    except asyncio.TimeoutError:
        state.error = make_error("login_timeout")
        if state.login_proc:
            state.login_proc.kill()
    except Exception as e:
        log.exception("login failed")
        state.error = make_error("login_failed", e)
    finally:
        state.login_proc = None
        state.login = {"active": False, "url": "", "code": "", "output": "", "qr": []}
        await refresh_license(force=True)


async def auto_connect_task():
    # Network can take a while after boot or wake; try for about two minutes.
    for attempt in range(8):
        await refresh_status()
        if state.status["connected"]:
            return
        await refresh_license(force=True)
        # Something else running (the user connecting, an update): try again later.
        if state.license["logged_in"] and claim("auto_connecting"):
            async with state.lock:
                try:
                    if await connect_vpn(state.prefs["location"]):
                        state.error = ""
                        return
                finally:
                    finish_work()
        await asyncio.sleep(15)


# Settings the panel never changes. A value moved from an older, user-writable
# data folder may have been changed behind its back, so check them on every load
# and restore the CLI default. Order matters: a TUN name cannot be cleared while
# "use existing TUN interface" is on.
SETTING_RULES = (
    # (line in `config show`, value accepted, command restoring the default)
    ("Mode", lambda v: v == "tun", ("config", "set-mode", "tun")),
    ("SOCKS host", lambda v: v == "127.0.0.1", ("config", "set-socks-host", "127.0.0.1")),
    ("SOCKS username", lambda v: v == "", ("config", "clear-socks-auth")),
    ("DNS upstream", lambda v: v.startswith("default"), ("config", "set-dns", "default")),
    ("Tunnel routing mode", lambda v: v in ("auto", "not set"), ("config", "set-tun-routing-mode", "auto")),
    ("Outbound interface override", lambda v: v == "not set", ("config", "set-bound-if-override", "")),
    ("Use existing TUN interface", lambda v: v in ("off", "default (off)"),
     ("config", "set-tun-device-name-use-existing", "off")),
    ("TUN interface name", lambda v: v == "not set", ("config", "set-tun-device-name", "")),
    # Off, DNS queries leave outside the tunnel. A new CLI shows "not set" until its
    # first connect turns it on (`connect -y` answers its question); set it at once.
    ("Change system DNS", lambda v: v == "on", ("config", "set-change-system-dns", "on")),
)


def parse_config(out):
    shown = {}
    for line in out.splitlines():
        key, sep, value = line.strip().partition(":")
        if sep:
            shown[key.strip().lower()] = value.strip().lower()
    return shown


def exclusions_listed(out):
    """`site-exclusions show` prints a header line and then one domain per line."""
    return any(line.strip() for line in out.splitlines()[1:])


async def enforce_cli_settings():
    """Restore the defaults of settings the panel never changes. Logs only the
    names of what was restored, never the values found. state.settings_ok tells
    whether every setting is now known to be at its default."""
    state.settings_ok = False
    rc, out = await run_cli("config", "show", timeout=15, log_output=False)
    if rc != 0:
        log.warning("settings not checked: config show -> %s", rc)
        return []
    shown = parse_config(out)
    restored, failed = [], []
    for name, accepted, command in SETTING_RULES:
        value = shown.get(name.lower())
        if value is not None and accepted(value):
            continue
        rc, _ = await run_cli(*command, timeout=15, log_output=False)
        (restored if rc == 0 else failed).append(name)
    rc, out = await run_cli("site-exclusions", "mode", timeout=15, log_output=False)
    if rc == 0 and "general" not in out.lower():
        # Clear the selective list too, then go back to the general mode.
        await run_cli("site-exclusions", "clear", timeout=15, log_output=False)
        rc, _ = await run_cli("site-exclusions", "mode", "general", timeout=15, log_output=False)
        (restored if rc == 0 else failed).append("exclusion mode")
    rc, out = await run_cli("site-exclusions", "show", timeout=15, log_output=False)
    if rc == 0 and exclusions_listed(out):
        rc, _ = await run_cli("site-exclusions", "clear", timeout=15, log_output=False)
        (restored if rc == 0 else failed).append("site exclusions")
    if restored:
        log.warning("restored default CLI settings: %s", ", ".join(restored))
    if failed:
        log.error("could not restore CLI settings: %s", ", ".join(failed))
    state.settings_ok = not failed
    return restored


def snapshot():
    return {
        "seq": next_seq(),
        # False: no events, so the frontend asks while connected instead.
        "events": events_sent(),
        "boot": BOOT_ID,
        "drops": state.drops,
        "installed": os.path.isfile(CLI_BIN),
        "version": state.version,
        "busy": state.busy,
        "error": state.error,
        "status": state.status,
        "license": state.license,
        "login": state.login,
        "prefs": state.prefs,
        "update": state.update,
        "ready": state.ready,
        # The result of checking the copy that actually runs, not a marker file.
        "verified": state.cli_verified,
        "blocked": bool(state.cli_blocked),
        # Commands whose last output matched no known form; the panel says the state may be old.
        "unknown_output": sorted(state.unknown_output),
    }


# Decky's end of the socket in this process (3.3.1 and 4.0.0): as Decky stops the plugin
# it closes its side, and UnixSocket._listen_for_method_call then reads "" over and over
# without giving the event loop a turn. If the plugin was busy just then, _unload never
# starts, and Decky kills the process 5 s on (SteamDeckHomebrew/decky-loader#975).
# Waiting there instead lets it; a Decky that stops reading at the end is not changed by it.
DECKY_SOCKET_MODULE = "decky_loader.localplatform.localsocket"


def mend_decky_socket():
    """True if mended now; False where there is no such loop, or it is mended already."""
    socket_class = getattr(sys.modules.get(DECKY_SOCKET_MODULE), "UnixSocket", None)
    read = getattr(socket_class, "_read_single_line", None)
    if read is None or getattr(read, "mended", False):
        return False

    @functools.wraps(read)
    async def read_single_line(self, reader):
        line = await read(self, reader)
        if not line and reader.at_eof():
            await asyncio.get_running_loop().create_future()  # until the process ends
        return line

    read_single_line.mended = True
    socket_class._read_single_line = read_single_line
    return True


class Plugin:
    async def _main(self):
        mend_decky_socket()  # first: anything may be under way as Decky stops the plugin
        try:
            await asyncio.to_thread(prepare_storage_blocking)
        except (OSError, PluginError) as e:
            log.error("storage refused: %s", e)
            state.error = make_error(getattr(e, "code", "run_dir_bad"), getattr(e, "detail", e))
        state.prefs = load_prefs()
        cached = load_cache()
        state.status.update(cached.get("status", {}))
        state.license.update(cached.get("license", {}))
        # Make and check the copy to run before anything (auto-connect included) uses it.
        if os.path.isfile(CLI_BIN):
            try:
                await asyncio.to_thread(stage_cli_blocking, True)
            except PluginError as e:
                state.error = make_error(e.code, e.detail)
            if state.cli_verified:
                await enforce_cli_settings()
        await refresh_version()
        if state.version and state.prefs["auto_connect"]:
            # Do not connect on our own with settings that may still be changed
            # (DNS, routes, exclusions); the user can still connect by hand.
            if state.settings_ok:
                spawn(auto_connect_task())
            else:
                log.warning("auto-connect skipped: CLI settings could not be checked or restored")
        if state.version:
            request_update_check()
            # Warm up so the first panel open already has fresh state.
            request_refresh()
        log.info("loaded, cli=%s", state.version or "missing")

    async def _unload(self):
        # The tunnel is a separate service and keeps running; only stop our helpers.
        if state.login_proc:
            state.login_proc.terminate()
        for task in list(state.tasks):
            task.cancel()

    async def get_state(self):
        # Answer with what we know now; the CLI calls run behind it and the
        # panel's next poll picks up their results.
        request_refresh()
        request_update_check()
        return snapshot()

    async def clear_error(self):
        state.error = ""
        return snapshot()

    async def install_cli(self):
        if claim("installing"):
            state.error = ""
            spawn(install_task())
        return snapshot()

    async def start_login(self):
        running = busy_now()
        if running:
            log.info("refused login: %s in progress", running)
        elif os.path.isfile(CLI_BIN):
            state.error = ""
            # Mark it started now, before the task runs, so the wait below and the
            # panel's next poll both see a login in progress.
            state.login = {"active": True, "url": "", "code": "", "output": "", "qr": []}
            spawn(login_task())
            # Give the CLI a moment to print its link before the panel polls again.
            for _ in range(20):
                if state.login["url"] or not state.login["active"]:
                    break
                await asyncio.sleep(0.25)
        return snapshot()

    async def cancel_login(self):
        if state.login_proc:
            state.login_proc.terminate()
        return snapshot()

    async def logout(self):
        if not claim("logging_out"):
            return snapshot()
        async with state.lock:
            try:
                await run_cli("disconnect", timeout=30)
                await run_cli("logout", timeout=30)
                await refresh_status()
                await refresh_license(force=True)
            finally:
                finish_work()
        return snapshot()

    async def list_locations(self, force=False):
        if force or not state.locations or time.monotonic() - state.locations_at > LOCATIONS_CACHE_SEC:
            rc, out = await run_cli("list-locations", timeout=60)
            parsed = parse_locations(out)
            if rc == 0 and out.strip():
                note_output("list-locations", bool(parsed), out)
            if parsed:
                state.locations = parsed
                state.locations_at = time.monotonic()
        return state.locations

    async def connect(self, location=None):
        if not claim("connecting"):
            return snapshot()
        async with state.lock:
            state.error = ""
            try:
                # Saved only once this connect runs: a refused one changes nothing.
                if location is not None:
                    state.prefs["location"] = location
                    save_prefs()
                if state.status["connected"]:
                    await run_cli("disconnect", timeout=30)
                await connect_vpn(state.prefs["location"])
            finally:
                finish_work()
        return snapshot()

    async def disconnect(self):
        if not claim("disconnecting"):
            return snapshot()
        async with state.lock:
            state.error = ""
            try:
                rc, out = await run_cli("disconnect", timeout=30)
                await refresh_status()
                if state.status["connected"]:
                    state.error = make_error("disconnect_failed", out.splitlines()[-1] if out else "")
            finally:
                finish_work()
        return snapshot()

    async def set_auto_connect(self, enabled):
        state.prefs["auto_connect"] = bool(enabled)
        save_prefs()
        return snapshot()

    async def set_top_bar_icon(self, enabled):
        state.prefs["top_bar_icon"] = bool(enabled)
        save_prefs()
        return snapshot()

    async def set_location(self, city):
        """Remember a location without connecting; the next connect uses it. Not
        while other work runs: a connect in progress keeps the location it took."""
        running = busy_now()
        if running:
            log.info("refused set_location: %s in progress", running)
            return snapshot()
        state.prefs["location"] = city or ""
        save_prefs()
        return snapshot()

    async def toggle_favorite(self, city):
        favorites = state.prefs.setdefault("favorites", [])
        if not city:
            return snapshot()
        if city in favorites:
            favorites.remove(city)
        else:
            favorites.append(city)
        save_prefs()
        return snapshot()

    async def set_favorites(self, cities):
        """Save a new favorites order. Only reorders: unknown cities are ignored and
        favorites missing from the list keep their place at the end."""
        current = state.prefs.setdefault("favorites", [])
        ordered = [city for city in dict.fromkeys(cities or []) if city in current]
        ordered += [city for city in current if city not in ordered]
        state.prefs["favorites"] = ordered
        save_prefs()
        return snapshot()

    async def check_update(self):
        running = busy_now()
        if running:
            log.info("refused check_update: %s in progress", running)
            return snapshot()
        state.error = ""
        seq = state.work_seq
        try:
            await refresh_version()
            await check_update(force=True, seq=seq)
        except Exception as e:
            log.exception("update check failed")
            state.error = make_error("update_check_failed", e)
        return snapshot()

    async def update_cli(self):
        if claim("updating"):
            state.error = ""
            spawn(install_task(updating=True))
        return snapshot()

    async def uninstall_cli(self):
        """Remove the CLI together with its login and config. Favorites and the
        plugin's own preferences stay."""
        # A login in progress is ended here rather than waited for.
        if not claim("uninstalling", during_login=True):
            return snapshot()
        async with state.lock:
            state.error = ""
            try:
                if state.login_proc:
                    state.login_proc.terminate()
                if os.path.isfile(CLI_BIN):
                    await run_cli("disconnect", timeout=30)
                    # Logging out frees this device's slot on the AdGuard account.
                    await run_cli("logout", timeout=30)
                await asyncio.to_thread(remove_run_copy)
                await asyncio.to_thread(remove_cli_files_blocking)
                state.version = ""
                state.status = {"connected": False, "location": "", "mode": ""}
                state.seen_connected = False
                state.interface = ""
                state.license = {"logged_in": False, "email": "", "tier": "", "valid_until": ""}
                state.license_at = 0.0
                state.unknown_output.clear()
                state.locations = []
                state.update = {"latest": "", "available": False, "checked": False}
                state.ready = False
                save_cache()
                log.info("adguardvpn-cli removed")
            except Exception as e:
                log.exception("uninstall failed")
                state.error = make_error("uninstall_failed", e)
            finally:
                finish_work()
        return snapshot()
