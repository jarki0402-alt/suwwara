from fastapi import FastAPI, HTTPException
from pydantic import BaseModel
import yt_dlp
import json
import logging
import urllib.error
import urllib.parse
import urllib.request
import os
import shutil
import threading
import time

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

app = FastAPI()

# Self-healing: nothing restarts a wedged container on its own (Docker only restarts one whose process exits), and a
# hung yt-dlp/BotGuard call used to leave every resolve failing until someone ran `docker compose restart` by hand.
# The process exits instead and `restart: unless-stopped` brings it back in a few seconds.
HUNG_AFTER_S = 45
# A JavaScript client (web_music, JS_CLIENTS) gets longer: Node solving YouTube's challenge on a VM that is already
# swapping took 20-40 s on 2026-12-19, and 45 s from the start of the whole resolve killed the service in the middle of
# solves that would have worked, throwing away what it had learned (see the state file below) and starting over. The
# clock restarts when that client starts, so a resolve still cannot hang forever, only longer while Node is working.
JS_HUNG_AFTER_S = 120
# How long a resolve waits for the one JavaScript slot (_js_slot) before going on without that client.
JS_WAIT_S = 60
MAX_CONSECUTIVE_INFRA_FAILURES = 5
INFRA_ERROR_MARKERS = ('timed out', 'timeout', 'temporary failure', 'network is unreachable', 'connection refused', 'connection reset', 'name or service not known')
# Thread -> the time by which its resolve must be done, else the watchdog restarts the service.
_inflight: dict[int, float] = {}
_state_lock = threading.Lock()
_infra_failures = 0


def set_deadline(seconds: float) -> None:
    """From now, this thread's resolve gets `seconds` more before the watchdog calls it hung."""
    token = threading.get_ident()
    with _state_lock:
        if token in _inflight:
            _inflight[token] = time.time() + seconds


def _watchdog() -> None:
    while True:
        time.sleep(5)
        with _state_lock:
            soonest = min(_inflight.values(), default=None)
        if soonest is not None and time.time() > soonest:
            logger.error('A resolve ran past its deadline (%ss, %ss while Node solves a challenge); exiting so the container restarts.', HUNG_AFTER_S, JS_HUNG_AFTER_S)
            # What it learned so far survives the restart (save_state is defined below; only called long after import).
            save_state()
            os._exit(1)


threading.Thread(target=_watchdog, daemon=True).start()


class ResolveRequest(BaseModel):
    video_id: str
    quality: str  # audio: 'high' or 'low'; video: ignored (every quality comes back, see VIDEO_LADDER)
    kind: str = 'audio'  # 'audio' or 'video'
    # The server's own warming, nobody waiting on it: never uses the backup account (resolve_info).
    background: bool = False
    # googlevideo answered 403 for this video's last link while streaming it (server/src/routes/audio.ts): the next link
    # comes another way, see note_forbidden.
    forbidden: bool = False

EXT_TO_MIME = {
    'm4a': 'audio/mp4',
    'webm': 'audio/webm',
    'opus': 'audio/opus',
    'mp3': 'audio/mpeg',
}

# The H.264 MP4 rungs of YouTube's ladder, by itag, each labelled with its quality name. By itag rather than height:
# a widescreen film-look MV's "1080p" file is 1920x804, its height says nothing. H.264 only: the one codec every phone
# decodes in hardware, iPhones included; VP9/AV1 would be smaller but software-decoded (hot, stuttering) on older
# Androids and absent from iOS's HLS.
VIDEO_LADDER = {'133': '240', '134': '360', '135': '480', '136': '720', '137': '1080'}

def video_variants(info) -> list:
    """Every rung this video has, lowest first. All of them come from one extraction (the formats list carries every
    URL), so adaptive quality costs a single yt-dlp turn, not one per quality."""
    variants = []
    for f in info.get('formats') or []:
        tier = VIDEO_LADDER.get(str(f.get('format_id')))
        if not tier or not f.get('url') or f.get('protocol') not in ('https', 'http'):
            continue
        variants.append({
            'tier': tier,
            'url': f['url'],
            'httpHeaders': f.get('http_headers') or info.get('http_headers', {}),
            'width': f.get('width'),
            'height': f.get('height'),
            'kbps': f.get('tbr'),
            'codecs': f.get('vcodec'),
        })
    variants.sort(key=lambda v: int(v['tier']))
    return variants

def format_selector(quality: str, kind: str) -> str:
    if kind == 'video':
        # Picks the top-level URL, the fallback when a client gives no ladder (only the 360p file with sound, which
        # still plays muted). The ladder itself is read from the formats list, see video_variants.
        return 'bestvideo[height<=720][vcodec^=avc1][ext=mp4]/bestvideo[height<=720][ext=mp4]/best[height<=720][ext=mp4]'
    if quality == 'low':
        # A video YouTube has auto-dubbed carries several audio tracks, and "worst" sorts the original LAST: plain
        # worstaudio picked the English AI dub of an Indonesian story (139-0 "English (US)" over 139-1 "Indonesian
        # original"). The original is the one labelled so; a video with a single track has no label and falls through.
        # bestaudio below already prefers the original (yt-dlp ranks it by language_preference).
        return 'worstaudio[ext=m4a][format_note*=original]/worstaudio[ext=m4a]/worstaudio/worst[ext=mp4]/worst'
    return 'bestaudio[ext=m4a]/bestaudio/best[ext=mp4]/best'

# visionos first: it gets the real adaptive formats (m4a audio, 720p H.264 video) without a JavaScript challenge, ~1.8s
# per resolve. yt-dlp's own default (visionos + web) took 4-6s, the web client's player JS is solved in Node on every
# resolve. The android/ios pair used to be the only setting, but YouTube's SABR-only experiment strips their adaptive
# URLs, leaving just the 360p video+audio file, which this service then handed out as "audio"; it stays as the last
# resort so something always plays.
# web_music replaced web as the second attempt (2026-11-18): YouTube now forces SABR on the web client, so it returned
# no downloadable formats at all and every visionos refusal fell through to the 360p file. web_music (YouTube Music's
# own client) still gets plain m4a URLs, ~3 s with its JavaScript challenge solved in Node (yt-dlp-ejs, Dockerfile).
CLIENT_ATTEMPTS = (['visionos'], ['web_music'], ['android', 'ios'])
# The backup account's client. visionos and android/ios take no cookies; of the clients that do, web/web_safari get
# SABR only (no formats), tv is refused ("The page needs to be reloaded"), mweb's URLs answer 403. Tested 2026-11-18.
ACCOUNT_CLIENTS = ['web_music']
# web_music's JavaScript challenge is solved in Node, ~300MB for a few seconds, once per YouTube player version (then
# cached, docker-compose.yml). On this 1GB VM that is only taken when RAM + swap can absorb it; otherwise the client is
# skipped (the anonymous order goes on to android/ios, the account waits), never risking the OOM killer.
JS_CLIENTS = {'web_music'}
MIN_FREE_FOR_JS_MB = 600
# Off unless WEB_MUSIC_ENABLED=true (.env, 2026-12-22). From the VM, web_music links almost never streamed whole (E5:
# 0/40, every one 403 at ~1.1MB with the Node bgutil server's tokens), yet each try cost a Node solve, ~390MB and ~2.9 s
# of CPU, the load spikes of 2026-12-19/20. Off, the order is visionos then android/ios, and the backup account (whose
# only client is web_music) is idle too. Worth turning back on with the Rust bgutil server (BGUTIL_IMAGE), whose tokens
# made web_music stream whole in E6, once that is confirmed on the VM.
WEB_MUSIC_ENABLED = os.environ.get('WEB_MUSIC_ENABLED', '').strip().lower() in ('1', 'true', 'yes', 'on')
# One Node solve at a time, whatever asks for it (/resolve, /extras, a music video). Two at once on this VM (2026-12-19:
# two `MainThread` processes at 130% CPU each, half the CPU time in swap waits) made both slow enough to pass the
# watchdog. The backend's single resolve slot is meant to prevent that, but it is not the only caller.
_js_slot = threading.Semaphore(1)

class JsBusy(Exception):
    """The JavaScript slot stayed taken for JS_WAIT_S: this client is skipped for this resolve. Says nothing about the
    video or the account. (Worded without "timeout": INFRA_ERROR_MARKERS would count it as a network failure.)"""

def enough_memory_for(clients) -> bool:
    if not JS_CLIENTS.intersection(clients or []):
        return True
    try:
        # A container's /proc/meminfo shows the VM's own figures (no per-container view is set up here).
        with open('/proc/meminfo') as f:
            info = {line.split(':')[0]: int(line.split()[1]) for line in f}
        free_mb = (info.get('MemAvailable', 0) + info.get('SwapFree', 0)) // 1024
    except (OSError, ValueError, IndexError):
        return True
    if free_mb < MIN_FREE_FOR_JS_MB:
        logger.warning('Skipping %s: only %sMB of RAM + swap free, its JavaScript challenge may need ~300MB.', clients, free_mb)
        return False
    return True

# Which attempt worked last time for a video, so its next resolve (a music video's picture right after its sound, a
# re-resolve hours later) skips the clients that already failed it. Bounded: oldest dropped past the cap.
# visionos is still asked first every time: its "no" costs ~1 s and no Node, and its "not a bot" is about a video for a
# few hours, not forever. Skipping it (the first version) kept a video on web_music for good once visionos had refused
# it once, and with this memory kept across restarts (2026-12-20) that meant for good: LztS3R1PZQA and h8P_C4CgXhU
# were handed out visionos links again, yet kept getting web_music links that died after a few seconds.
MAX_REMEMBERED_CLIENTS = 500
_working_client: dict[str, int] = {}

def attempts_for(video_id: str):
    first = _working_client.get(video_id, 0)
    return [0] + list(range(max(first, 1), len(CLIENT_ATTEMPTS)))

def remember_client(video_id: str, attempt: int) -> None:
    with _state_lock:
        changed = _working_client.pop(video_id, None) is not None
        if attempt > 0:
            _working_client[video_id] = attempt
            changed = True
            while len(_working_client) > MAX_REMEMBERED_CLIENTS:
                _working_client.pop(next(iter(_working_client)))
    if changed:
        mark_state_dirty()

POT_PROVIDER = 'http://bgutil-provider:4416'
# Every client but visionos needs a GVS PO token for its audio URLs (web_music, android and ios all: yt-dlp's
# GVS_PO_TOKEN_POLICY). Without one yt-dlp drops every adaptive format and the 360p video file is all that is left.
POT_FREE_CLIENTS = {'visionos'}
# The plugin gives bgutil-provider 5 s to answer its /ping, then goes on without tokens. On this 1GB VM an idle
# provider sits in swap (2026-11-18: 1 MB in RAM, 100 MB swapped) and its first ping took 5.9 s: web_music then came
# back with only the 360p file, for listeners and the backup account alike. One ping of our own with room to page it
# back in, just before a client that needs it, so the plugin's ping finds it awake (~10 ms when it already is).
POT_WAKE_TIMEOUT_S = 15
# A provider that did not answer 15 s is down, not asleep: the next clients of the same resolve (and the next minute's
# resolves) do not wait for it again, or one resolve could stack 15 s waits into the 45 s watchdog (HUNG_AFTER_S).
POT_DOWN_SKIP_S = 60
_pot_down_until = 0.0

def wake_pot_provider(clients) -> None:
    global _pot_down_until
    if clients and set(clients) <= POT_FREE_CLIENTS:
        return
    if time.time() < _pot_down_until:
        return
    started = time.time()
    try:
        urllib.request.urlopen(f'{POT_PROVIDER}/ping', timeout=POT_WAKE_TIMEOUT_S).read()
    except Exception as e:
        # yt-dlp's own ping says the rest: its warning, then the 360p file. Nothing here should fail a resolve.
        _pot_down_until = time.time() + POT_DOWN_SKIP_S
        logger.warning('bgutil-provider did not answer a wake-up ping (%s)', str(e)[:160])
        return
    took = time.time() - started
    if took > 1:
        logger.info('bgutil-provider took %.1fs to wake up (it was swapped out)', took)

def extract(video_id: str, fmt: str, clients, cookiefile=None, ydl_logger=None, check_link=True):
    youtube_args = {'player_client': clients} if clients else {}
    ydl_opts = {
        'format': fmt,
        'js_runtimes': {'node': {}},
        'extractor_args': {
            'youtube': youtube_args,
            'youtubepot-bgutilhttp': {'base_url': [POT_PROVIDER]},
        },
        'quiet': True,
        'no_warnings': True,
        'socket_timeout': 20,
    }
    if cookiefile:
        ydl_opts['cookiefile'] = cookiefile
    if ydl_logger:
        ydl_opts['logger'] = ydl_logger
    needs_js = bool(JS_CLIENTS.intersection(clients or []))
    if needs_js:
        set_deadline(JS_WAIT_S + 10)
        if not _js_slot.acquire(timeout=JS_WAIT_S):
            set_deadline(HUNG_AFTER_S)
            raise JsBusy(f'{clients} skipped: another JavaScript challenge was still being solved after {JS_WAIT_S}s')
        set_deadline(JS_HUNG_AFTER_S)
    try:
        wake_pot_provider(clients)
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=False)
    finally:
        if needs_js:
            _js_slot.release()
            # The clients after this one (android/ios, or nothing) are back on the ordinary clock.
            set_deadline(HUNG_AFTER_S)
    if not info or not info.get('url'):
        raise Exception("No stream URL found in extracted info")
    if check_link and not streams_to_the_end(info):
        raise LinkRefused(f"{clients}: link refused (403) at its end, a bad session or a token YouTube did not take")
    return info


class LinkRefused(Exception):
    pass

# A link can resolve fine, play its first ~1.1MB, and then answer 403 to everything after.
#  - Token clients (web_music, android/ios): YouTube did not accept the GVS PO token (yt-dlp's PO Token Guide, "403
#    midway"). 2026-12-20 on the VM: every web_music link 206 at byte 0, 403 at 1MB, 2MB, 4.7MB.
#  - visionos too (E6, 2026-12-22): per session, not per link. All links of one session stream whole or all die at
#    ~1.1MB, and about 1 session in 3 to 6 is a bad one. yt-dlp starts a new session every resolve, which is why it
#    looked random (31-33 of 40 whole).
# Handed out, such a link plays a minute or so and dies, the backend re-resolves, and the song loops or skips. The old
# check asked for byte 1,048,576, which a bad link still serves (it fails from ~1.1MB); the file's last 1KB is what
# tells them apart. One small request (~0.1-0.3 s) here, so the next session or client gets its turn while the listener
# is still waiting for the start.
STREAM_PROBE_TIMEOUT_S = 6

def link_size(info) -> int:
    """Exact sizes first: an approximate one can point past the end, which answers 416 and so passes unchecked."""
    if info.get('filesize'):
        return int(info['filesize'])
    try:
        clen = int(urllib.parse.parse_qs(urllib.parse.urlparse(info['url']).query).get('clen', ['0'])[0])
    except ValueError:
        clen = 0
    return clen or int(info.get('filesize_approx') or 0)

def streams_to_the_end(info) -> bool:
    size = link_size(info)
    if size <= 1024:
        # No size to aim at (or a file smaller than the probe): nothing to check against, keep it.
        return True
    headers = dict(info.get('http_headers') or {})
    headers['Range'] = f'bytes={size - 1024}-{size - 1}'
    try:
        with urllib.request.urlopen(urllib.request.Request(info['url'], headers=headers), timeout=STREAM_PROBE_TIMEOUT_S) as response:
            response.read()
        return True
    except urllib.error.HTTPError as e:
        return e.code != 403
    except Exception:
        # A network blip says nothing about the link: keep it rather than throw away one that may well play.
        return True

# A bad visionos session is fixed by another session, which yt-dlp starts on every extraction: up to this many per
# resolve (E6: one in 3-6 sessions is bad and they sometimes come in a row; 3 gave 151/152 whole links). Only for the
# token-free clients: a token client's 403 is its token, which another session does not change.
SESSIONS_PER_TOKEN_FREE_CLIENT = 3

def extract_whole(video_id: str, fmt: str, clients):
    tries = SESSIONS_PER_TOKEN_FREE_CLIENT if set(clients or []) <= POT_FREE_CLIENTS else 1
    for n in range(tries):
        try:
            return extract(video_id, fmt, clients)
        except LinkRefused:
            if n == tries - 1:
                raise
            logger.info(f"{video_id}: {clients} link refused at its end (a bad session), trying a fresh session")


# ---- Why YouTube said no, and the backup account ----------------------------------------------------------------
#
# Three kinds of "no" need different answers (2026-11, a night of "try again" in the logs):
#  - limited: "Sign in to confirm you're not a bot" / "try again later". YouTube distrusts this VM's IP for a while;
#    every client is refused at once, so trying the other two only adds requests to an IP already under suspicion.
#  - account: age-restricted or "Please sign in". The same video fails forever without an account.
#  - gone: private, removed, members-only, blocked in the VM's country. No account fixes these.
# The backend remembers the answer (server/src/youtube/refusals.ts): gone/account for everyone, "limited" only for
# prefetches, so a listener's own tap always gets a fresh try (and the account, see resolve_info).
#
# The backup account (a throwaway Google account's cookies, never the owner's own) carries only what anonymous
# resolving cannot, inside the same request, so the listener sees a slightly slower start instead of an error.
# Which way goes first is decided per request, see the notes above VIDEO_ACCOUNT_FIRST_S.

class Refused(Exception):
    def __init__(self, reason: str, error: Exception):
        super().__init__(str(error))
        self.reason = reason

GONE_MARKERS = ('private video', 'has been removed', 'members-only', 'join this channel', 'account associated with this video has been terminated')
# Also "gone", but one client can say this about a video another client plays (visionos refuses some videos web plays,
# see CLIENT_ATTEMPTS), so these only count once every client has said it.
# Never a bare "is not available": yt-dlp's own "Requested format is not available" (a client with no usable format)
# matched it and marked playable songs gone for 24 hours (2026-11-18).
MAYBE_GONE_MARKERS = ('video unavailable', 'video is unavailable', 'video is not available', 'available in your country', 'no longer available')
LIMITED_MARKERS = ('not a bot', 'try again later')
ACCOUNT_MARKERS = ('confirm your age', 'age-restricted', 'inappropriate for some users', 'please sign in', 'sign in to view')

def refusal_kind(message: str):
    text = message.lower()
    # yt-dlp's own words, not YouTube's: this client found no format we can use. Says nothing about the video.
    if 'requested format is not available' in text:
        return None
    # Before "gone": YouTube's rate limit reads "Video unavailable. This content isn't available, try again later".
    if any(m in text for m in LIMITED_MARKERS):
        return 'limited'
    if any(m in text for m in GONE_MARKERS):
        return 'gone'
    if any(m in text for m in ACCOUNT_MARKERS):
        return 'account'
    if any(m in text for m in MAYBE_GONE_MARKERS):
        return 'maybe-gone'
    return None

# Mounted read-only from ./youtube-account on the host (docker-compose.yml). yt-dlp writes rotated cookies back to the
# file it was given, so it works on a private copy, refreshed whenever the mounted file is replaced.
ACCOUNT_COOKIES = '/account/cookies.txt'
WORKING_COOKIES = '/tmp/youtube-cookies.txt'

# Which way to ask first is decided per request, from what YouTube said lately (2026-11-17: for 40 minutes YouTube
# refused four trending songs with "not a bot" on every client while every other song resolved anonymously, so the
# refusal was about those videos, not the whole IP):
#  - a video refused anonymously goes to the account first for a while: waiting for its anonymous "no" again only
#    makes the listener wait ~3 s longer for the same answer;
#  - refusals on several different videos in a short time mean the IP itself is distrusted: everyone goes to the
#    account first, until an anonymous resolve works again (a probe every few minutes, or the warmer), not a fixed time;
#  - otherwise anonymous first, as always: one account carrying every listener from a datacenter IP is exactly what
#    gets an account flagged, so it carries only what anonymous resolving cannot.
# forbidden: an anonymous link that resolved but streamed 403 (ResolveRequest.forbidden), as long as a "not a bot".
VIDEO_ACCOUNT_FIRST_S = {'limited': 6 * 60 * 60, 'account': 7 * 24 * 60 * 60, 'forbidden': 6 * 60 * 60}
MAX_ACCOUNT_FIRST_VIDEOS = 500
LIMITED_WINDOW_S = 10 * 60
LIMITED_VIDEOS_FOR_ACCOUNT_FIRST = 3
# A ceiling, not the expected length: the first anonymous success ends it.
ACCOUNT_FIRST_FOR_S = 30 * 60
PROBE_EVERY_S = 5 * 60
# The account refused too (dead cookies, or the account itself flagged): leave it alone for a while, never hammer it.
ACCOUNT_REST_S = 10 * 60
# Far below yt-dlp's documented ~2000 videos/hour for an account, so even a long night of account-first stays
# unremarkable. Past it, resolving falls back to anonymous until the hour rolls over.
ACCOUNT_PER_HOUR = 200

_account_lock = threading.Lock()
_account = {
    'source_mtime': None,
    'rest_until': 0.0,
    'first_until': 0.0,
    'last_probe_at': 0.0,
    'last_ok_at': None,
    'last_fail_at': None,
    'last_error': None,
    'ok': 0,
    'failed': 0,
    # Account resolves in a row that ended without audio for a reason that is not a refusal (no usable format, the
    # client changed): two of them rest the account like a refusal does, so a broken account way never slows songs down.
    'no_audio_streak': 0,
    # The mtime of the cookies file YouTube logged out (CookiesWatch), so the account sits out until it is replaced.
    'dead_mtime': None,
}
# Video id -> when it was last refused as "limited", for counting distinct videos in LIMITED_WINDOW_S. Bounded by the
# window: older entries are dropped on every write.
_limited_at: dict[str, float] = {}
# Video id -> until when it goes to the account first. Bounded: oldest dropped past the cap.
_account_first_videos: dict[str, float] = {}
# When the account was used, within the last hour (at most ACCOUNT_PER_HOUR entries).
_account_uses: list[float] = []

def account_cookiefile():
    """The private working copy, or None when no account is set up, it is resting, its hourly allowance is spent, or
    the VM has no room for its client right now (enough_memory_for)."""
    if not enough_memory_for(ACCOUNT_CLIENTS):
        return None
    try:
        mtime = os.stat(ACCOUNT_COOKIES).st_mtime
    except OSError:
        return None
    now = time.time()
    with _account_lock:
        if mtime != _account['source_mtime']:
            shutil.copyfile(ACCOUNT_COOKIES, WORKING_COOKIES)
            _account['source_mtime'] = mtime
            # New cookies: whatever made the old ones rest no longer applies.
            _account['rest_until'] = 0.0
        if _account['dead_mtime'] == mtime or now < _account['rest_until']:
            return None
        _account_uses[:] = [t for t in _account_uses if now - t < 3600]
        if len(_account_uses) >= ACCOUNT_PER_HOUR:
            return None
    return WORKING_COOKIES

def note_limited(video_id: str) -> None:
    now = time.time()
    with _account_lock:
        for vid in [v for v, t in _limited_at.items() if now - t >= LIMITED_WINDOW_S]:
            _limited_at.pop(vid, None)
        _limited_at[video_id] = now
        if len(_limited_at) >= LIMITED_VIDEOS_FOR_ACCOUNT_FIRST and now >= _account['first_until']:
            _account['first_until'] = now + ACCOUNT_FIRST_FOR_S
            logger.warning('%s different videos refused as "not a bot" within %ss: the backup account goes first until anonymous resolving works again.', len(_limited_at), LIMITED_WINDOW_S)

def note_anonymous_ok() -> None:
    with _account_lock:
        if _account['first_until'] > time.time():
            logger.info('Anonymous resolving works again: back to anonymous first.')
        _account['first_until'] = 0.0
        _limited_at.clear()

def remember_account_first(video_id: str, why: str) -> None:
    with _account_lock:
        _account_first_videos.pop(video_id, None)
        _account_first_videos[video_id] = time.time() + VIDEO_ACCOUNT_FIRST_S[why]
        while len(_account_first_videos) > MAX_ACCOUNT_FIRST_VIDEOS:
            _account_first_videos.pop(next(iter(_account_first_videos)))
    mark_state_dirty()

# Which way each video's last link came from ('account', or the anonymous clients that gave it, e.g. 'web_music'), so a
# 403 on it sends the next resolve another way (note_forbidden). In memory only and bounded: it matters for the
# minutes between a link going out and it failing.
MAX_LAST_WAY_VIDEOS = 500
_last_way: dict[str, str] = {}

def remember_last_way(video_id: str, way: str) -> None:
    with _account_lock:
        _last_way.pop(video_id, None)
        _last_way[video_id] = way
        while len(_last_way) > MAX_LAST_WAY_VIDEOS:
            _last_way.pop(next(iter(_last_way)))

# web_music links YouTube refuses while they stream (2026-12-20, on the VM): they resolve, pass the 1MB probe, play a
# few seconds, then answer 403. Every retry was one more Node solve (~300MB, full CPU for 10+ s): LztS3R1PZQA got six
# in two minutes, load 5.5 on the 1GB VM, every other listener and the Discord bot stuttering, and the song never
# played. So a 403 on a web_music link (ResolveRequest.forbidden) keeps web_music, anonymous and the account alike
# (ACCOUNT_CLIENTS is web_music too), away from that video for WEB_MUSIC_REST_S. Two different videos in that time
# mean YouTube is not taking its tokens from this IP at all: web_music rests for everyone. No probe of our own: when the
# rest ends, the next song that needs it is the test, and if that one is refused too, it rests again at once. A song
# only web_music could carry then fails once and fast (the player skips it) instead of looping.
WEB_MUSIC_REST_S = 30 * 60
WEB_MUSIC_403_VIDEOS_TO_REST = 2
MAX_WEB_MUSIC_REFUSED = 500
_web_music_refused: dict[str, float] = {}
_web_music_rest_until = 0.0

def web_music_usable(video_id: str) -> bool:
    if not WEB_MUSIC_ENABLED:
        return False
    now = time.time()
    with _account_lock:
        if now < _web_music_rest_until:
            return False
        until = _web_music_refused.get(video_id)
        if until is not None and until <= now:
            _web_music_refused.pop(video_id, None)
            return True
        return until is None

def note_web_music_403(video_id: str, kind: str) -> None:
    global _web_music_rest_until
    now = time.time()
    with _account_lock:
        for vid in [v for v, until in _web_music_refused.items() if until <= now]:
            _web_music_refused.pop(vid, None)
        _web_music_refused.pop(video_id, None)
        _web_music_refused[video_id] = now + WEB_MUSIC_REST_S
        while len(_web_music_refused) > MAX_WEB_MUSIC_REFUSED:
            _web_music_refused.pop(next(iter(_web_music_refused)))
        just_rested = 0 < _web_music_rest_until <= now < _web_music_rest_until + WEB_MUSIC_REST_S
        rest = now >= _web_music_rest_until and (just_rested or len(_web_music_refused) >= WEB_MUSIC_403_VIDEOS_TO_REST)
        if rest:
            _web_music_rest_until = now + WEB_MUSIC_REST_S
    if rest:
        logger.warning(f"{video_id} ({kind}): its web_music link streamed 403 too; YouTube is not taking web_music's tokens from this IP, web_music (and the backup account) rests for {WEB_MUSIC_REST_S}s")
    else:
        logger.warning(f"{video_id} ({kind}): its web_music link streamed 403, web_music is kept away from it for {WEB_MUSIC_REST_S}s")

def attempts_to_try(video_id: str):
    """attempts_for, minus what this VM cannot afford right now (enough_memory_for) and web_music while it is kept away
    (note_web_music_403). Never empty: android/ios, the last attempt, needs neither Node nor web_music."""
    return [attempt for attempt in attempts_for(video_id) if enough_memory_for(CLIENT_ATTEMPTS[attempt])
            and not (JS_CLIENTS.intersection(CLIENT_ATTEMPTS[attempt]) and not web_music_usable(video_id))]

def note_forbidden(video_id: str, kind: str) -> bool:
    """The video's last link streamed 403. True when the next resolve should skip the account. Going to the account
    after every 403 (the first version, 2026-12-20) turned songs the anonymous way would have carried into holds,
    because the account's own links were the ones YouTube refused to stream. So: a web_music link failed, the
    account's or an anonymous one -> web_music (and with it the account) is kept away from the video
    (note_web_music_403); another anonymous link failed -> the account goes first."""
    with _account_lock:
        last_way = _last_way.get(video_id, '')
        if last_way == 'account':
            _account_first_videos.pop(video_id, None)
    if last_way == 'innertube':
        # Its link passed the end check and still died: yt-dlp's own order takes this video for a while.
        logger.warning(f"{video_id} ({kind}): its innertube link was refused while streaming (403), yt-dlp resolves it for {INNERTUBE_SKIP_S}s")
        skip_innertube_for(video_id)
        return True
    if last_way == 'account' or JS_CLIENTS.intersection(last_way.split('+')):
        if last_way == 'account':
            mark_state_dirty()
        note_web_music_403(video_id, kind)
        return True
    logger.warning(f"{video_id} ({kind}): its last link was refused while streaming (403), the backup account goes first for it")
    remember_account_first(video_id, 'forbidden')
    return False

def video_goes_to_account_first(video_id: str) -> bool:
    with _account_lock:
        until = _account_first_videos.get(video_id)
        if until is None:
            return False
        if until <= time.time():
            _account_first_videos.pop(video_id, None)
            return False
        return True

class CookiesWatch:
    """yt-dlp's logger on the account path, listening for one warning: YouTube has logged the cookies out (2026-11-18:
    exported from a browser that stayed open, they were rotated within hours). yt-dlp then carries on signed out, so
    every "account" resolve was a slower anonymous one (~3.5 s, ~300MB of Node) and nothing said so. Silent otherwise,
    as quiet + no_warnings keep the anonymous path."""

    def __init__(self) -> None:
        self.dead = False

    def warning(self, msg: str) -> None:
        if 'cookies are no longer valid' in msg:
            self.dead = True

    def debug(self, msg: str) -> None:
        pass

    def info(self, msg: str) -> None:
        pass

    def error(self, msg: str) -> None:
        pass

def note_cookies_dead() -> None:
    with _account_lock:
        if _account['dead_mtime'] != _account['source_mtime']:
            logger.error('Backup YouTube account cookies are no longer valid (logged out by YouTube): not used until youtube-account/cookies.txt is replaced.')
        _account['dead_mtime'] = _account['source_mtime']

def extract_with_account(video_id: str, fmt: str, cookiefile: str):
    with _account_lock:
        _account_uses.append(time.time())
    watch = CookiesWatch()
    try:
        info = extract(video_id, fmt, ACCOUNT_CLIENTS, cookiefile, watch)
    except JsBusy:
        # Never reached YouTube: neither a use of the hourly allowance nor a mark against the account.
        with _account_lock:
            if _account_uses:
                _account_uses.pop()
        raise
    except Exception as e:
        if watch.dead:
            note_cookies_dead()
        kind = refusal_kind(str(e))
        with _account_lock:
            _account['failed'] += 1
            _account['last_fail_at'] = time.time()
            _account['last_error'] = str(e)[:300]
            _account['no_audio_streak'] = _account['no_audio_streak'] + 1 if kind is None else 0
            # Refused as a bot, or asked to sign in while signed in: the cookies are dead or the account is flagged.
            # An age check the account cannot pass says nothing about the cookies.
            if kind == 'limited' or (kind == 'account' and 'confirm your age' not in str(e).lower()):
                _account['rest_until'] = time.time() + ACCOUNT_REST_S
                logger.error('Backup YouTube account refused (%s); resting it for %ss. Replace youtube-account/cookies.txt if this repeats.', str(e)[:160], ACCOUNT_REST_S)
            elif _account['no_audio_streak'] >= 2:
                _account['rest_until'] = time.time() + ACCOUNT_REST_S
                _account['no_audio_streak'] = 0
                logger.error('Backup YouTube account gave no audio twice in a row (%s); resting it for %ss.', str(e)[:160], ACCOUNT_REST_S)
        raise
    if watch.dead:
        # It still played, signed out, so the listener keeps it; it just is not the account's doing.
        note_cookies_dead()
        return info
    with _account_lock:
        _account['ok'] += 1
        _account['last_ok_at'] = time.time()
        _account['no_audio_streak'] = 0
    return info

# ---- innertube: the Rust fast path in front of yt-dlp (INNERTUBE_ENABLED, 2026-12-22) ------------------------------
#
# server/innertube-service: innertube-rs with the visionos client only, one session kept while its links stream to the
# end, a fresh one when they do not. E6 from a home IP: ~0.4 s and ~7 ms of CPU per song (yt-dlp: 1.2 s, ~240 ms), 151
# of 152 links whole, ~5MB of RAM. It does only what visionos does (no account, no age-restricted videos, audio m4a
# only), so anything it cannot do, or does wrong, falls back to yt-dlp below exactly as before.
INNERTUBE_ENABLED = os.environ.get('INNERTUBE_ENABLED', '').strip().lower() in ('1', 'true', 'yes', 'on')
INNERTUBE_URL = os.environ.get('INNERTUBE_URL', 'http://innertube:8080')
# The service caps a resolve at ~20 s; a little more here so its own answer, not ours, says what happened.
INNERTUBE_TIMEOUT_S = 25
# Down (not running, crashed, not yet pulled): yt-dlp only for a minute, rather than a failed connect on every song.
INNERTUBE_DOWN_SKIP_S = 60
_innertube_down_until = 0.0
# Videos innertube could not play, or whose innertube link died while streaming (note_forbidden): yt-dlp only for a
# while. Bounded like the other per-video maps.
INNERTUBE_SKIP_S = 6 * 60 * 60
MAX_INNERTUBE_SKIPPED = 500
_innertube_skipped: dict[str, float] = {}

def innertube_usable(video_id: str) -> bool:
    if not INNERTUBE_ENABLED or time.time() < _innertube_down_until:
        return False
    with _account_lock:
        until = _innertube_skipped.get(video_id)
        if until is not None and until <= time.time():
            _innertube_skipped.pop(video_id, None)
            return True
        return until is None

def skip_innertube_for(video_id: str) -> None:
    with _account_lock:
        _innertube_skipped.pop(video_id, None)
        _innertube_skipped[video_id] = time.time() + INNERTUBE_SKIP_S
        while len(_innertube_skipped) > MAX_INNERTUBE_SKIPPED:
            _innertube_skipped.pop(next(iter(_innertube_skipped)))

def resolve_with_innertube(video_id: str, quality: str):
    """An info dict shaped like yt-dlp's (the fields resolve_one reads), or None: yt-dlp then resolves as before."""
    global _innertube_down_until
    body = json.dumps({'video_id': video_id, 'quality': 'low' if quality == 'low' else 'high'}).encode()
    request = urllib.request.Request(f'{INNERTUBE_URL}/resolve', data=body, headers={'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(request, timeout=INNERTUBE_TIMEOUT_S) as response:
            data = json.loads(response.read())
    except urllib.error.HTTPError as e:
        try:
            detail = json.loads(e.read())
        except Exception:
            detail = {}
        reason = detail.get('reason') or str(e.code)
        # The video itself (age-restricted, private, no m4a): yt-dlp is asked, and innertube is not, for a while.
        # A bad run of sessions or a timeout says nothing about the video: just this once.
        if reason in ('unplayable', 'no-m4a'):
            skip_innertube_for(video_id)
        logger.info(f"{video_id}: innertube {reason} ({str(detail.get('message') or '')[:160]}), yt-dlp resolves it")
        return None
    except Exception as e:
        _innertube_down_until = time.time() + INNERTUBE_DOWN_SKIP_S
        logger.warning(f"innertube did not answer ({str(e)[:160]}), yt-dlp only for {INNERTUBE_DOWN_SKIP_S}s")
        return None
    if not isinstance(data, dict) or not data.get('url'):
        return None
    return {
        'url': data['url'],
        'http_headers': data.get('httpHeaders') or {},
        'format_id': data.get('formatId'),
        'duration': data.get('duration'),
        'ext': data.get('ext') or 'm4a',
    }

def resolve_info(video_id: str, fmt: str, kind: str, background: bool = False, forbidden: bool = False, quality: str = 'high'):
    """(info, via_account, way). Raises Refused when YouTube said no in a way the backend should remember.

    background: the server's own warming (resolveWarmer.ts), which nobody is waiting on: never spends the account.
    forbidden: the last link streamed 403, so this resolve goes the other way from the one that link came from
    (note_forbidden). Before, a 403 only ever got another link the same way (2026-12-20, 5pJYJwfTkQ8 looping all night)."""
    skip_account_first = forbidden and not background and note_forbidden(video_id, kind)
    # The warmer's songs too: at ~7 ms of CPU a song it is the cheapest way to have them ready.
    if kind == 'audio' and innertube_usable(video_id):
        info = resolve_with_innertube(video_id, quality)
        if info:
            note_anonymous_ok()
            return info, False, 'innertube'
    # The account's only client is web_music: while web_music is kept away (note_web_music_403), so is the account.
    cookiefile = None if background or not web_music_usable(video_id) else account_cookiefile()
    if cookiefile:
        now = time.time()
        video_first = video_goes_to_account_first(video_id)
        everyone_first = now < _account['first_until']
        if everyone_first and not video_first and now - _account['last_probe_at'] >= PROBE_EVERY_S:
            # One listener in a few minutes goes the anonymous way so the mode can end. If it is still refused, that
            # costs one client's "no" (~1-3 s): the loop below stops at the first refusal when the account is there.
            with _account_lock:
                _account['last_probe_at'] = now
        elif (video_first or everyone_first) and not skip_account_first:
            try:
                return extract_with_account(video_id, fmt, cookiefile), True, 'account'
            except Exception as e:
                if refusal_kind(str(e)) in ('gone', 'maybe-gone'):
                    raise Refused('gone', e)
                # Anything else: the anonymous order below still gets its chance, without asking the account twice.
                cookiefile = None

    refused = None
    order = attempts_to_try(video_id)
    for position, attempt in enumerate(order):
        clients = CLIENT_ATTEMPTS[attempt]
        try:
            info = extract_whole(video_id, fmt, clients)
            remember_client(video_id, attempt)
            note_anonymous_ok()
            return info, False, '+'.join(clients)
        except Exception as e:
            why = refusal_kind(str(e))
            if why == 'gone':
                raise Refused('gone', e)
            # With an account to fall back on, the other anonymous clients are skipped: they get the same answer.
            # Without one, every client is still tried, exactly as before.
            if why in ('limited', 'account') and cookiefile:
                refused = (why, e)
                break
            if position == len(order) - 1:
                if why:
                    refused = ('gone' if why == 'maybe-gone' else why, e)
                    break
                raise
            logger.warning(f"{video_id} ({kind}): client {clients} failed ({str(e)[:160]}), trying {CLIENT_ATTEMPTS[order[position + 1]]}")

    why, error = refused
    if why == 'limited':
        note_limited(video_id)
    if why in ('limited', 'account'):
        remember_account_first(video_id, why)
    if cookiefile and why != 'gone':
        logger.warning(f"{video_id} ({kind}): refused without an account ({why}), trying the backup account")
        try:
            return extract_with_account(video_id, fmt, cookiefile), True, 'account'
        except Exception as e:
            if refusal_kind(str(e)) in ('gone', 'maybe-gone'):
                raise Refused('gone', e)
    raise Refused(why, error)

# Identical resolves that arrive while one is running wait for its answer instead of starting their own (2026-12-19: the
# backend gave up after 15 s, the player retried, and a second Node solve for the same song started beside the first).
# Holds only what is running right now, so it cannot grow past the number of requests in flight.
COALESCE_WAIT_S = 130
_coalesce_lock = threading.Lock()
_coalesced: dict[tuple, 'SharedResolve'] = {}

class SharedResolve:
    def __init__(self) -> None:
        self.done = threading.Event()
        self.result = None
        self.error: HTTPException | None = None

@app.post("/resolve")
def resolve_audio(req: ResolveRequest):
    key = (req.video_id, req.quality, req.kind, req.background)
    with _coalesce_lock:
        shared = _coalesced.get(key)
        leader = shared is None
        if leader:
            shared = SharedResolve()
            _coalesced[key] = shared
    if not leader:
        logger.info(f"{req.video_id} ({req.kind}): same resolve already running, waiting for its answer")
        if not shared.done.wait(COALESCE_WAIT_S):
            raise HTTPException(status_code=502, detail='the same resolve is still running')
        if shared.error is not None:
            raise shared.error
        return shared.result
    try:
        shared.result = resolve_one(req)
        return shared.result
    except HTTPException as e:
        shared.error = e
        raise
    except Exception as e:
        shared.error = HTTPException(status_code=502, detail=str(e))
        raise
    finally:
        with _coalesce_lock:
            _coalesced.pop(key, None)
        shared.done.set()

def resolve_one(req: ResolveRequest):
    fmt = format_selector(req.quality, req.kind)
    global _infra_failures
    token = threading.get_ident()
    with _state_lock:
        _inflight[token] = time.time() + HUNG_AFTER_S
    try:
        info, via_account, way = resolve_info(req.video_id, fmt, req.kind, req.background, req.forbidden, req.quality)
        # The warmer's links too: they are cached and handed to listeners like any other (resolveWarmer.ts).
        remember_last_way(req.video_id, way)

        with _state_lock:
            _infra_failures = 0
        ext = info.get('ext')
        return {
            "url": info['url'],
            "mimeType": 'video/mp4' if req.kind == 'video' else EXT_TO_MIME.get(ext, 'audio/mp4'),
            "httpHeaders": info.get('http_headers', {}),
            "formatId": info.get('format_id'),
            "duration": info.get('duration'),
            "variants": video_variants(info) if req.kind == 'video' else None,
            "viaAccount": via_account,
        }
    except Refused as e:
        # YouTube answered, so nothing is wrong with this service: never counted as a network failure.
        logger.error(f"yt-dlp refused {req.kind} for {req.video_id} ({e.reason}): {str(e)[:300]}")
        raise HTTPException(status_code=502, detail={'reason': e.reason, 'message': str(e)[:500]})
    except Exception as e:
        logger.error(f"yt-dlp failed to resolve {req.kind} for {req.video_id}: {str(e)}")
        # Only network-shaped failures count: a private or removed video fails on its own without anything being wrong.
        if any(marker in str(e).lower() for marker in INFRA_ERROR_MARKERS):
            with _state_lock:
                _infra_failures += 1
                too_many = _infra_failures >= MAX_CONSECUTIVE_INFRA_FAILURES
            if too_many:
                logger.error('%s network failures in a row; exiting so the container restarts.', MAX_CONSECUTIVE_INFRA_FAILURES)
                os._exit(1)
        raise HTTPException(status_code=502, detail=str(e))
    finally:
        with _state_lock:
            _inflight.pop(token, None)


@app.get("/account")
def account_status():
    """The backup account at a glance, for the admin console (server/src/routes/admin.ts)."""
    try:
        mtime = os.stat(ACCOUNT_COOKIES).st_mtime
    except OSError:
        mtime = None
    configured = mtime is not None
    now = time.time()
    with _account_lock:
        state = dict(_account)
        now_first = sum(1 for until in _account_first_videos.values() if until > now)
        used_last_hour = sum(1 for t in _account_uses if now - t < 3600)
    return {
        'configured': configured,
        # YouTube logged these cookies out: the file has to be exported again (DEPLOY.md §15). Clears once replaced.
        'cookiesDead': configured and state['dead_mtime'] == mtime,
        'resting': configured and now < state['rest_until'],
        'restUntil': state['rest_until'] or None,
        'firstUntil': state['first_until'] if now < state['first_until'] else None,
        'lastOkAt': state['last_ok_at'],
        'lastFailAt': state['last_fail_at'],
        'lastError': state['last_error'],
        'ok': state['ok'],
        'failed': state['failed'],
        # Videos that currently go to the account first (refused anonymously lately, or age-restricted).
        'needsAccount': now_first,
        'usedLastHour': used_last_hour,
        'perHour': ACCOUNT_PER_HOUR,
        # The account's only client is web_music: with it off (WEB_MUSIC_ENABLED) the account is never asked.
        'webMusicEnabled': WEB_MUSIC_ENABLED,
    }


# ---- What this service learned, kept across restarts ---------------------------------------------------------------
#
# Which videos go to the account first, and which client worked last per video, used to live only in memory. Every
# restart (the watchdog's, a deploy, Docker's own) forgot them, and on 2026-12-19 that turned into a loop: the songs
# that needed the slow path paid for every refused client again, which was exactly what got the service killed next.
# Kept in the yt-dlp cache volume (docker-compose.yml), a few KB at most: both maps stay capped at 500.
STATE_FILE = '/root/.cache/yt-dlp/suwwara-state.json'
# Written at most this often, from one small thread: a burst of resolves is one write, not one per resolve.
STATE_SAVE_EVERY_S = 5
_state_dirty = threading.Event()
_save_lock = threading.Lock()

def mark_state_dirty() -> None:
    _state_dirty.set()

def save_state() -> None:
    try:
        now = time.time()
        with _account_lock:
            account_first = {v: until for v, until in _account_first_videos.items() if until > now}
        with _state_lock:
            # By client name, not position: a reordered CLIENT_ATTEMPTS must not send a video to the wrong client.
            working = {v: '+'.join(CLIENT_ATTEMPTS[i]) for v, i in _working_client.items() if 0 < i < len(CLIENT_ATTEMPTS)}
        data = json.dumps({'version': 1, 'accountFirst': account_first, 'workingClient': working})
        with _save_lock:
            os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
            tmp = STATE_FILE + '.tmp'
            with open(tmp, 'w') as f:
                f.write(data)
            # Atomic: a restart in the middle of a write leaves the previous file, never half of one.
            os.replace(tmp, STATE_FILE)
    except Exception as e:
        logger.warning('Could not save %s (%s); resolving goes on without it.', STATE_FILE, str(e)[:160])

def load_state() -> None:
    try:
        with open(STATE_FILE) as f:
            data = json.load(f)
    except FileNotFoundError:
        return
    except Exception as e:
        logger.warning('Ignoring unreadable %s (%s).', STATE_FILE, str(e)[:160])
        return
    now = time.time()
    by_name = {'+'.join(clients): i for i, clients in enumerate(CLIENT_ATTEMPTS)}
    try:
        account_first = data.get('accountFirst') or {}
        working = data.get('workingClient') or {}
        with _account_lock:
            for video_id, until in account_first.items():
                if isinstance(video_id, str) and isinstance(until, (int, float)) and until > now:
                    _account_first_videos[video_id] = float(until)
            while len(_account_first_videos) > MAX_ACCOUNT_FIRST_VIDEOS:
                _account_first_videos.pop(next(iter(_account_first_videos)))
        with _state_lock:
            for video_id, name in working.items():
                attempt = by_name.get(name) if isinstance(name, str) else None
                if isinstance(video_id, str) and attempt:
                    _working_client[video_id] = attempt
            while len(_working_client) > MAX_REMEMBERED_CLIENTS:
                _working_client.pop(next(iter(_working_client)))
        logger.info('Loaded %s: %s videos go to the account first, %s remembered clients.', STATE_FILE, len(_account_first_videos), len(_working_client))
    except Exception as e:
        logger.warning('Ignoring %s (%s).', STATE_FILE, str(e)[:160])

def _state_saver() -> None:
    while True:
        _state_dirty.wait()
        time.sleep(STATE_SAVE_EVERY_S)
        _state_dirty.clear()
        save_state()

load_state()
threading.Thread(target=_state_saver, daemon=True).start()
logger.info('web_music (and the backup account): %s. innertube fast path: %s.',
            'on' if WEB_MUSIC_ENABLED else 'off (WEB_MUSIC_ENABLED)', f'on ({INNERTUBE_URL})' if INNERTUBE_ENABLED else 'off (INNERTUBE_ENABLED)')


# ---- Podcast episodes: chapters + transcript -------------------------------------------------------------------

class ExtrasRequest(BaseModel):
    video_id: str

MAX_CUES = 6000
CAPTION_FETCH_TIMEOUT_S = 15

def caption_track(info):
    """The captions in the video's own language: the creator's own first, else YouTube's speech recognition of the
    original audio ("<lang>-orig"; plain "<lang>" in automatic_captions can be a machine translation)."""
    lang = info.get('language')
    subs = info.get('subtitles') or {}
    auto = info.get('automatic_captions') or {}
    candidates = []
    if lang:
        candidates += [(subs.get(lang), False), (auto.get(f'{lang}-orig'), True), (auto.get(lang), True)]
    candidates += [(subs[k], False) for k in subs if k != 'live_chat']
    candidates += [(auto[k], True) for k in auto if k.endswith('-orig')]
    for tracks, is_auto in candidates:
        for track in tracks or []:
            if track.get('ext') == 'json3' and track.get('url'):
                return track['url'], is_auto
    return None, False

def compact_cues(data):
    """json3 (one event per caption window, ~500KB for half an hour) -> short sentences with a start time, ~10x smaller.
    Lines are joined until a sentence ends, ~8s pass, or the line gets long, so the transcript reads like text."""
    cues = []
    current = None
    for event in data.get('events') or []:
        segs = event.get('segs')
        if not segs:
            continue
        text = ''.join(seg.get('utf8', '') for seg in segs).replace('\n', ' ').strip()
        if not text:
            continue
        start = (event.get('tStartMs') or 0) / 1000
        if current and start - current['s'] < 8 and len(current['t']) < 160 and not current['t'].endswith(('.', '?', '!')):
            current['t'] += ' ' + text
        else:
            current = {'s': round(start, 1), 't': text}
            cues.append(current)
            if len(cues) >= MAX_CUES:
                break
    return cues

@app.post("/extras")
def episode_extras(req: ExtrasRequest):
    # One extraction for both, through the same clients as /resolve; the caption file itself is a plain GET.
    token = threading.get_ident()
    with _state_lock:
        _inflight[token] = time.time() + HUNG_AFTER_S
    try:
        info = None
        order = attempts_to_try(req.video_id)
        for position, attempt in enumerate(order):
            try:
                # Only chapters and captions are read from it, never the audio link: no link check.
                info = extract(req.video_id, format_selector('low', 'audio'), CLIENT_ATTEMPTS[attempt], check_link=False)
                break
            except Exception:
                if position == len(order) - 1:
                    raise
        chapters = [
            {'title': c.get('title') or '', 'start': round(c.get('start_time') or 0, 1)}
            for c in (info.get('chapters') or [])
        ]
        transcript = None
        url, is_auto = caption_track(info)
        if url:
            try:
                request = urllib.request.Request(url, headers=info.get('http_headers') or {})
                body = urllib.request.urlopen(request, timeout=CAPTION_FETCH_TIMEOUT_S).read()
                cues = compact_cues(json.loads(body)) if body else []
                if cues:
                    transcript = {'lang': info.get('language'), 'auto': is_auto, 'cues': cues}
            except Exception as e:
                logger.warning(f"{req.video_id}: captions failed ({str(e)[:160]})")
        return {'duration': info.get('duration'), 'chapters': chapters, 'transcript': transcript}
    except Exception as e:
        logger.error(f"yt-dlp failed to read extras for {req.video_id}: {str(e)}")
        raise HTTPException(status_code=502, detail=str(e))
    finally:
        with _state_lock:
            _inflight.pop(token, None)
