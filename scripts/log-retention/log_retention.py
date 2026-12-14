#!/usr/bin/python3
"""Keep the Whistle/Aura service logs to the last 24 hours and at most 1 GB on disk.

Run hourly by launchd (ing.whistle.log-retention, see install.sh). Each run:
  1. copies each live log into a gzip segment in ARCHIVE_DIR and empties the live file
     in place (copy-truncate: the services keep their open file handles, nothing restarts);
  2. deletes segments whose content is older than 24 hours;
  3. if live logs + segments still use more than 1 GB on disk, deletes the oldest
     segments, and as a last resort truncates the biggest live log.

The first time a log is seen, only its last 24 hours are kept (found by its timestamps;
a log without timestamps is kept whole if it was written in the last 24 hours, else dropped).
A writer that does not open its log in append mode leaves a sparse hole after a truncate;
the copy starts at the first data byte (SEEK_DATA), so the hole costs no disk and no time.
"""
import fcntl, glob, gzip, json, os, re, sys, time
from datetime import datetime, timezone, timedelta

HOME = os.path.expanduser("~")
RETAIN_SECONDS = 24 * 3600
CAP_BYTES = 1024 ** 3                      # live logs + archive, on disk
# Outside ~/Documents: macOS privacy protection (TCC) blocks launchd jobs from listing it.
ARCHIVE_DIR = f"{HOME}/work/space/logs/archive"
STATE_FILE = f"{ARCHIVE_DIR}/.state.json"
LOCK_FILE = f"{ARCHIVE_DIR}/.lock"

# Nothing under ~/Documents: launchd jobs may not read it (TCC). Services log to
# ~/work/space/logs instead (AuraService, AuraMath, copier moved there 2026-12-15).
ROTATED = [
    f"{HOME}/work/space/logs/*.log",
    f"{HOME}/Library/Logs/whistle-*.log",
    f"{HOME}/work/whistle-site/.astro/dev.log",
    "/opt/homebrew/var/log/postgresql@16.log",
    "/opt/homebrew/var/log/nginx/*.log",
    f"{HOME}/.ollama/logs/*.log",
]
# Trimmed by their own scripts (whistle-sync.log keeps ~3h and is diffed for score
# changes): counted towards the cap but never rotated.
OWN_LOG = f"{HOME}/Library/Logs/whistle-log-retention.log"     # this script's launchd log
SELF_MANAGED = {f"{HOME}/Library/Logs/whistle-sync.log", OWN_LOG}

CHUNK = 8 * 1024 * 1024

# A timestamp only counts at the start of a line (after an optional "[" or "time="),
# so dates inside the message text (search queries, release dates) are ignored.
TS_ISO = re.compile(rb"(?m)^\[?(?:time=|\[GIN\] )?(\d{4})[-/](\d{2})[-/](\d{2})(?:[T ]| - )(\d{2}):(\d{2}):(\d{2})(?:[.,]\d+)?\s?(Z|[+-]\d{2}:?\d{2}|UTC|GMT|IST|PST|PDT)?")
TS_CLF = re.compile(rb"(?m)^\S+ \S+ \S+ \[(\d{2})/(\w{3})/(\d{4}):(\d{2}):(\d{2}):(\d{2}) ([+-]\d{4})\]")
MONTHS = {m: i + 1 for i, m in enumerate("Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split())}


def log(msg):
    print(f"{datetime.now().strftime('%Y-%m-%d %H:%M:%S')} {msg}", flush=True)


def tz_of(s):
    if not s:
        return None
    s = s.decode()
    if s in ("Z", "UTC", "GMT"):
        return timezone.utc
    named = {"IST": (5, 30), "PST": (-8, 0), "PDT": (-7, 0)}
    if s in named:
        h, m = named[s]
        return timezone(timedelta(hours=h, minutes=m if h >= 0 else -m))
    s = s.replace(":", "")
    sign = -1 if s[0] == "-" else 1
    return timezone(sign * timedelta(hours=int(s[1:3]), minutes=int(s[3:5])))


def first_timestamp(buf):
    """Epoch seconds of the first timestamp in buf, or None."""
    best = None
    m = TS_ISO.search(buf)
    if m:
        y, mo, d, h, mi, s = (int(x) for x in m.groups()[:6])
        try:
            dt = datetime(y, mo, d, h, mi, s, tzinfo=tz_of(m.group(7)))
            best = (m.start(), dt.timestamp())   # naive = local time
        except ValueError:
            pass
    m = TS_CLF.search(buf)
    if m and (best is None or m.start() < best[0]) and m.group(2).decode() in MONTHS:
        d, mon, y, h, mi, s, z = m.groups()
        dt = datetime(int(y), MONTHS[mon.decode()], int(d), int(h), int(mi), int(s), tzinfo=tz_of(z))
        best = (m.start(), dt.timestamp())
    return best[1] if best else None


def ts_at(fd, offset, end):
    """Timestamp of the first full line at/after offset (looks up to 4 MB ahead)."""
    window = 64 * 1024
    while True:
        os.lseek(fd, offset, os.SEEK_SET)
        buf = os.read(fd, min(window, end - offset))
        nl = buf.find(b"\n") if offset else -1
        ts = first_timestamp(buf[nl + 1:])
        if ts is not None or window >= 4 * 1024 * 1024 or offset + window >= end:
            return ts
        window *= 4


def cutoff_offset(fd, start, end, cutoff):
    """First line offset whose timestamp is >= cutoff (binary search; logs are in time order).
    Returns start if the log has no timestamps, end if everything is older."""
    if ts_at(fd, start, end) is None:
        return None                           # no timestamps
    lo, hi = start, end
    while hi - lo > 64 * 1024:
        mid = (lo + hi) // 2
        ts = ts_at(fd, mid, end)
        if ts is None or ts >= cutoff:
            hi = mid
        else:
            lo = mid
    # walk the last stretch line by line
    os.lseek(fd, lo, os.SEEK_SET)
    buf = os.read(fd, hi - lo + 4 * 1024 * 1024 + 64 * 1024)
    pos = 0 if lo == start else buf.find(b"\n") + 1
    while 0 <= pos < len(buf):
        nxt = buf.find(b"\n", pos)
        line = buf[pos:nxt if nxt >= 0 else len(buf)]
        ts = first_timestamp(line)
        if ts is not None and ts >= cutoff:
            return lo + pos
        if nxt < 0:
            break
        pos = nxt + 1
    return end


def data_start(fd, size):
    try:
        return os.lseek(fd, 0, os.SEEK_DATA)
    except OSError:                           # ENXIO: all hole, or no SEEK_DATA support
        return size if size else 0


def slug(path):
    p = path.replace(HOME + "/", "").replace("/opt/homebrew/var/log/", "brew/")
    return re.sub(r"[^A-Za-z0-9.@-]+", "_", p).lstrip("._")   # no hidden files


def rotate(path, state, now):
    st = os.stat(path)
    first_time = path not in state
    state[path] = now
    if st.st_size == 0:
        return
    with open(path, "rb") as f:
        fd = f.fileno()
        end = st.st_size
        start = data_start(fd, end)
        if first_time:
            off = cutoff_offset(fd, start, end, now - RETAIN_SECONDS) if start < end else end
            if off is None:                   # no timestamps: keep only if recently written
                off = start if st.st_mtime >= now - RETAIN_SECONDS else end
            if off > start:
                log(f"first run: dropping {(off - start) / 1e6:.1f} MB older than 24h from {path}")
            start = off
        copied = 0
        if start < end:
            name = f"{ARCHIVE_DIR}/{slug(path)}.{datetime.fromtimestamp(now).strftime('%Y%m%d-%H%M%S')}.gz"
            with gzip.open(name + ".part", "wb", compresslevel=6) as gz:
                pos = start
                while True:
                    # catch up with anything written while we copied, then truncate at once
                    end = max(end, os.fstat(fd).st_size)
                    if pos >= end:
                        break
                    while pos < end:
                        os.lseek(fd, pos, os.SEEK_SET)
                        buf = os.read(fd, min(CHUNK, end - pos))
                        if not buf:
                            break
                        gz.write(buf)
                        pos += len(buf)
                        copied += len(buf)
                    if os.fstat(fd).st_size <= end:
                        break
            os.rename(name + ".part", name)
        os.truncate(path, 0)
    if copied:
        log(f"rotated {path}: {copied / 1e6:.1f} MB -> {os.path.getsize(name) / 1e6:.1f} MB gz")


def _unlistable(d):
    try:
        os.listdir(d)
        return False
    except FileNotFoundError:
        return False
    except OSError:
        return True


def trim_own_log(now):
    """Keep this script's own log (launchd stdout, opened in append mode) to the last 24h."""
    try:
        lines = open(OWN_LOG, "rb").read().splitlines(keepends=True)
    except FileNotFoundError:
        return
    cutoff = datetime.fromtimestamp(now - RETAIN_SECONDS).strftime("%Y-%m-%d %H:%M:%S").encode()
    keep = [l for l in lines if l[:19] >= cutoff]
    if len(keep) < len(lines):
        os.truncate(OWN_LOG, 0)
        sys.stdout.buffer.write(b"".join(keep))
        sys.stdout.flush()


def disk_bytes(path):
    try:
        return os.stat(path).st_blocks * 512
    except FileNotFoundError:
        return 0


def main():
    os.makedirs(ARCHIVE_DIR, exist_ok=True)
    lock = open(LOCK_FILE, "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        log("another run is in progress; skipping")
        return
    now = time.time()
    trim_own_log(now)
    try:
        state = json.load(open(STATE_FILE))
    except (FileNotFoundError, ValueError):
        state = {}

    for g in ROTATED:                         # glob() hides permission errors; report them
        d = os.path.dirname(g)
        if os.path.isdir(d) and not os.access(d, os.R_OK | os.X_OK) or _unlistable(d):
            log(f"ERROR cannot read {d} (macOS privacy protection?); its logs are not rotated")
    live = sorted({p for g in ROTATED for p in glob.glob(g) if os.path.isfile(p)})
    for path in live:
        if path in SELF_MANAGED:
            continue
        try:
            rotate(path, state, now)
        except Exception as e:                # one bad file must not stop the others
            log(f"ERROR rotating {path}: {e!r}")
    json.dump(state, open(STATE_FILE + ".tmp", "w"), indent=1)
    os.replace(STATE_FILE + ".tmp", STATE_FILE)

    # A segment holds what was written in the hour before its mtime, so dropping
    # segments older than 23h keeps at most ~24h of logs at any moment.
    segs = sorted(glob.glob(f"{ARCHIVE_DIR}/*.gz"), key=os.path.getmtime)
    for s in list(segs):
        if os.path.getmtime(s) < now - (RETAIN_SECONDS - 3600):
            os.remove(s)
            segs.remove(s)
    for p in glob.glob(f"{ARCHIVE_DIR}/*.part"):   # left by a crashed run
        if os.path.getmtime(p) < now - 3600:
            os.remove(p)

    live_all = sorted(set(live) | {p for p in SELF_MANAGED if os.path.isfile(p)})
    total = sum(map(disk_bytes, live_all)) + sum(map(disk_bytes, segs))
    while total > CAP_BYTES and segs:
        s = segs.pop(0)
        total -= disk_bytes(s)
        os.remove(s)
        log(f"over 1 GB cap: removed {os.path.basename(s)}")
    while total > CAP_BYTES:
        big = max(live_all, key=disk_bytes)
        if disk_bytes(big) == 0:
            break
        total -= disk_bytes(big)
        os.truncate(big, 0)
        log(f"over 1 GB cap: emptied {big}")
    log(f"done: {len(segs)} segments, {total / 1e6:.0f} MB on disk (cap {CAP_BYTES / 1e6:.0f} MB)")


if __name__ == "__main__":
    sys.exit(main())
