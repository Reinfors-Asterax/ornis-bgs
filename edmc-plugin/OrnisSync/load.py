"""
Ornis Sync — EDMC Plugin for Elite Dangerous Fleet Carrier owners.

Automatically verifies Fleet Carrier ownership and syncs live carrier status,
docking permissions, services, location, and jump schedules (including remote
jumps and disconnect-before-arrival recovery) to Ornis.

Performance & sync guarantees:
- O(1) early exit on non-carrier journal events (zero lock/UI overhead).
- Single FIFO background worker queue ensures strict chronological event ordering.
- Reuses a persistent HTTP keep-alive session with bounded retry on transient errors.
- Atomic state persistence runs off the main EDMC UI thread.
"""

from __future__ import annotations

import json
import logging
import os
import queue
import threading
import time
import tkinter as tk
from collections.abc import Mapping
from datetime import datetime, timedelta, timezone
from tkinter import ttk
from typing import Any, Dict, List, Optional, Tuple
import urllib.error
import urllib.parse
import urllib.request

try:
    import requests  # type: ignore
except ImportError:
    requests = None  # type: ignore

import myNotebook as nb  # type: ignore
from config import appname, config  # type: ignore

# Newer EDMC versions replaced nb.Entry with nb.EntryMenu
Entry = getattr(nb, "EntryMenu", None) or getattr(nb, "Entry", None) or ttk.Entry

PLUGIN_NAME = "OrnisSync"
PLUGIN_VERSION = "1.3.0"

CFG_API_URL = "ornis_sync_api_url"
CFG_TOKEN = "ornis_sync_token"
DEFAULT_API_URL = "https://ornis.asterax.xyz"

# Elite Dangerous carrier jump timing offsets relative to DepartureTime
ARRIVAL_OFFSET_SECONDS = 1 * 60 + 15   # 1m 15s after DepartureTime
ARRIVAL_GRACE_SECONDS = 25             # Extra grace before inferring arrival

HANDLED_EVENTS = frozenset(
    {
        "Location",
        "Docked",
        "Undocked",
        "CarrierStats",
        "CarrierJumpRequest",
        "CarrierJumpCancelled",
        "CarrierJump",
        "CarrierDockingPermission",
        "CarrierNameChange",
    }
)

STATE_FILE = os.path.join(os.path.dirname(__file__), "ornis_carrier_state.json")
UI_UPDATE_EVENT = "<<OrnisSyncUIUpdate>>"

logger = logging.getLogger(f"{appname}.{os.path.basename(os.path.dirname(__file__))}")
if not logger.hasHandlers():
    logger.setLevel(logging.INFO)
    _ch = logging.StreamHandler()
    _ch.setFormatter(
        logging.Formatter("%(asctime)s - %(name)s - %(levelname)s - %(message)s")
    )
    logger.addHandler(_ch)


def _parse_iso_utc(value: Optional[str]) -> Optional[datetime]:
    if not value or not isinstance(value, str):
        return None
    try:
        cleaned = value.strip()
        if cleaned.endswith("Z"):
            cleaned = cleaned[:-1] + "+00:00"
        dt = datetime.fromisoformat(cleaned)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except Exception:
        return None


def _decode_capi_vanity_name(raw: Any) -> str:
    if not isinstance(raw, str) or not raw.strip():
        return ""
    text = raw.strip()
    if len(text) % 2 == 0 and all(c in "0123456789abcdefABCDEF" for c in text):
        try:
            decoded = bytes.fromhex(text).decode("utf-8", errors="replace").strip()
            if decoded:
                return decoded
        except Exception:
            pass
    return text


class OrnisSyncManager:
    def __init__(self) -> None:
        self.lock = threading.RLock()
        self.carrier: Dict[str, Any] = {}
        self.state_dirty = False
        self.status_text = "Ready"

        # UI references (main thread only)
        self.app_frame: Optional[tk.Frame] = None
        self.api_url_var: Optional[tk.StringVar] = None
        self.token_var: Optional[tk.StringVar] = None
        self.status_label: Optional[tk.Label] = None
        self.carrier_label: Optional[tk.Label] = None
        self.location_label: Optional[tk.Label] = None
        self._ui_pending = False

        # Background FIFO queue & single worker thread
        self.sync_queue: "queue.Queue[Optional[Dict[str, Any]]]" = queue.Queue(maxsize=64)
        self.stop_event = threading.Event()
        self.worker_thread: Optional[threading.Thread] = None
        self.arrival_timer: Optional[threading.Timer] = None
        self._session: Any = None
        self._last_dedupe_key: Optional[Tuple[str, str, float]] = None

    # ---- Config helpers ----

    def get_api_url(self) -> str:
        raw = (config.get_str(CFG_API_URL) or DEFAULT_API_URL).strip().rstrip("/")
        if not raw:
            return DEFAULT_API_URL
        parsed = urllib.parse.urlparse(raw)
        host = (parsed.hostname or "").lower()
        if parsed.scheme == "https":
            return raw
        if parsed.scheme == "http" and host in ("localhost", "127.0.0.1"):
            return raw
        logger.warning("Refusing insecure non-HTTPS API URL '%s'; using default HTTPS URL", raw)
        return DEFAULT_API_URL

    def get_token(self) -> str:
        return (config.get_str(CFG_TOKEN) or "").strip()

    # ---- Atomic state persistence (runs off main thread) ----

    def load_state(self) -> None:
        with self.lock:
            if os.path.exists(STATE_FILE):
                try:
                    with open(STATE_FILE, "r", encoding="utf-8") as f:
                        data = json.load(f)
                        if isinstance(data, dict):
                            self.carrier = data
                            return
                except Exception as exc:
                    logger.warning("Failed to load carrier state: %s", exc)
            self.carrier = {}

    def mark_state_dirty(self) -> None:
        with self.lock:
            self.state_dirty = True

    def flush_state_if_dirty(self) -> None:
        with self.lock:
            if not self.state_dirty:
                return
            snapshot = dict(self.carrier)
            self.state_dirty = False

        tmp_path = f"{STATE_FILE}.tmp"
        try:
            with open(tmp_path, "w", encoding="utf-8") as f:
                json.dump(snapshot, f, separators=(",", ":"))
            os.replace(tmp_path, STATE_FILE)
        except Exception as exc:
            logger.warning("Failed to persist carrier state: %s", exc)

    # ---- UI updates (coalesced, non-blocking) ----

    def request_ui_refresh(self, status: Optional[str] = None) -> None:
        with self.lock:
            if status is not None:
                self.status_text = status
            if self._ui_pending or self.app_frame is None:
                return
            self._ui_pending = True
            frame = self.app_frame

        try:
            frame.event_generate(UI_UPDATE_EVENT, when="tail")
        except Exception:
            with self.lock:
                self._ui_pending = False

    def apply_ui_refresh(self, _event: Any = None) -> None:
        with self.lock:
            self._ui_pending = False
            status_txt = self.status_text
            name = self.carrier.get("name") or ""
            callsign = self.carrier.get("callsign") or ""
            sys_name = self.carrier.get("current_system") or ""
            body_name = self.carrier.get("current_body") or ""
            pending = self.carrier.get("pending_jump")

        if callsign and name:
            carrier_txt = f"{name} ({callsign})"
        elif callsign:
            carrier_txt = callsign
        else:
            carrier_txt = "No carrier synced yet"

        if isinstance(pending, dict) and pending.get("target_system"):
            loc_txt = f"{sys_name or 'Unknown'} -> {pending['target_system']}"
        elif sys_name and body_name and body_name != sys_name:
            loc_txt = f"{sys_name} ({body_name})"
        elif sys_name:
            loc_txt = sys_name
        else:
            loc_txt = "Location unknown"

        if self.status_label is not None:
            self.status_label.config(text=status_txt)
        if self.carrier_label is not None:
            self.carrier_label.config(text=carrier_txt)
        if self.location_label is not None:
            self.location_label.config(text=loc_txt)

    # ---- Carrier identity & arrival timer ----

    def is_own_carrier(self, market_id: Any = None, station_name: Any = None) -> bool:
        with self.lock:
            known_id = str(self.carrier.get("carrier_id") or "").strip()
            known_callsign = str(self.carrier.get("callsign") or "").strip().upper()

        if market_id is not None and known_id:
            return str(market_id).strip() == known_id

        if station_name and known_callsign:
            return str(station_name).strip().upper() == known_callsign

        return False

    def cancel_arrival_timer(self) -> None:
        with self.lock:
            if self.arrival_timer is not None:
                self.arrival_timer.cancel()
                self.arrival_timer = None

    def schedule_arrival_check(self) -> None:
        self.cancel_arrival_timer()
        with self.lock:
            pending = self.carrier.get("pending_jump")
            if not isinstance(pending, dict):
                return
            dep_dt = _parse_iso_utc(pending.get("departure_time"))
            if dep_dt is None:
                return
            eta_dt = dep_dt + timedelta(seconds=ARRIVAL_OFFSET_SECONDS + ARRIVAL_GRACE_SECONDS)
            delay = (eta_dt - datetime.now(timezone.utc)).total_seconds()

        if delay <= 0:
            self._emit_inferred_arrival()
        else:
            timer = threading.Timer(delay, self._emit_inferred_arrival)
            timer.daemon = True
            with self.lock:
                self.arrival_timer = timer
            timer.start()

    def _emit_inferred_arrival(self) -> None:
        with self.lock:
            pending = self.carrier.get("pending_jump")
            carrier_id = self.carrier.get("carrier_id")
            if not isinstance(pending, dict) or not carrier_id:
                return

            target_system = pending.get("target_system")
            target_sys_addr = pending.get("target_system_address")
            target_body = pending.get("target_body")
            callsign = self.carrier.get("callsign")
            name = self.carrier.get("name")
            cmdr = self.carrier.get("commander")

            if target_system:
                self.carrier["current_system"] = target_system
                self.carrier["current_body"] = target_body or ""
            self.carrier.pop("pending_jump", None)
            self.state_dirty = True

        self.request_ui_refresh()
        self.enqueue_sync(
            {
                "event": "CarrierJumpCompleted",
                "cmdr": cmdr,
                "carrier_system": target_system,
                "carrier_body": target_body,
                "docked_on_carrier": False,
                "entry": {
                    "event": "CarrierJumpCompleted",
                    "CarrierID": carrier_id,
                    "Callsign": callsign,
                    "Name": name,
                    "StarSystem": target_system,
                    "SystemAddress": target_sys_addr,
                    "Body": target_body,
                    "Inferred": True,
                },
            }
        )

    # ---- FIFO worker thread ----

    def start_worker(self) -> None:
        if self.worker_thread is not None and self.worker_thread.is_alive():
            return
        self.stop_event.clear()
        self.worker_thread = threading.Thread(
            target=self._worker_loop, name="OrnisSyncWorker", daemon=True
        )
        self.worker_thread.start()

    def stop_worker(self) -> None:
        self.cancel_arrival_timer()
        self.stop_event.set()
        try:
            self.sync_queue.put_nowait(None)
        except queue.Full:
            pass
        if self.worker_thread is not None:
            self.worker_thread.join(timeout=2.0)
            self.worker_thread = None
        self.flush_state_if_dirty()
        if self._session is not None:
            try:
                self._session.close()
            except Exception:
                pass
            self._session = None

    def enqueue_sync(self, payload: Dict[str, Any]) -> None:
        if not self.get_token():
            self.request_ui_refresh("Set token in Settings")
            return

        # Deduplicate identical non-jump events within 3 seconds
        ev = str(payload.get("event") or "")
        if ev in ("CarrierStats", "CarrierLocation", "CarrierCAPI"):
            sig = f"{ev}:{payload.get('carrier_system')}:{payload.get('entry', {}).get('Name')}"
            now = time.monotonic()
            with self.lock:
                if (
                    self._last_dedupe_key is not None
                    and self._last_dedupe_key[0] == ev
                    and self._last_dedupe_key[1] == sig
                    and (now - self._last_dedupe_key[2]) < 3.0
                ):
                    return
                self._last_dedupe_key = (ev, sig, now)

        try:
            self.sync_queue.put_nowait(payload)
        except queue.Full:
            # Drop oldest item if offline for a long time so newest state wins
            try:
                self.sync_queue.get_nowait()
            except queue.Empty:
                pass
            try:
                self.sync_queue.put_nowait(payload)
            except queue.Full:
                pass

    def _post_json(self, endpoint: str, token: str, payload: Dict[str, Any]) -> Tuple[int, Dict[str, Any]]:
        headers = {
            "Content-Type": "application/json",
            "Authorization": f"Bearer {token}",
            "User-Agent": f"EDMC-OrnisSync/{PLUGIN_VERSION}",
        }

        if requests is not None:
            if self._session is None:
                self._session = requests.Session()
            resp = self._session.post(endpoint, json=payload, headers=headers, timeout=10)
            try:
                data = resp.json() if resp.text else {}
            except Exception:
                data = {}
            return resp.status_code, data if isinstance(data, dict) else {}

        body = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(endpoint, data=body, method="POST", headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                data = json.loads(raw) if raw else {}
                return resp.status, data if isinstance(data, dict) else {}
        except urllib.error.HTTPError as exc:
            try:
                err_data = json.loads(exc.read().decode("utf-8", errors="replace"))
            except Exception:
                err_data = {}
            return exc.code, err_data if isinstance(err_data, dict) else {}

    def _send_with_retry(self, payload: Dict[str, Any]) -> None:
        token = self.get_token()
        if not token:
            return

        endpoint = f"{self.get_api_url()}/api/edmc/sync"
        max_attempts = 3

        for attempt in range(1, max_attempts + 1):
            if self.stop_event.is_set():
                return
            try:
                status_code, data = self._post_json(endpoint, token, payload)

                if 200 <= status_code < 300:
                    server_system = data.get("current_system")
                    server_callsign = data.get("callsign")
                    with self.lock:
                        if server_callsign and not self.carrier.get("callsign"):
                            self.carrier["callsign"] = server_callsign
                            self.state_dirty = True
                        if server_system and not self.carrier.get("current_system"):
                            self.carrier["current_system"] = server_system
                            self.state_dirty = True
                        callsign = server_callsign or self.carrier.get("callsign") or "Carrier"
                    suffix = " (Verified)" if data.get("verified") else ""
                    self.request_ui_refresh(f"Synced {callsign}{suffix}")
                    return

                err_msg = str(data.get("error") or f"HTTP {status_code}")
                # Do not retry 4xx client/auth errors
                if 400 <= status_code < 500:
                    logger.warning("OrnisSync rejected (%s): %s", status_code, err_msg)
                    self.request_ui_refresh(f"Sync error: {err_msg[:36]}")
                    return

                logger.warning(
                    "OrnisSync server error (%s, attempt %d/%d): %s",
                    status_code,
                    attempt,
                    max_attempts,
                    err_msg,
                )
            except Exception as exc:
                logger.warning(
                    "OrnisSync request failed (attempt %d/%d): %s",
                    attempt,
                    max_attempts,
                    exc,
                )

            if attempt < max_attempts:
                self.stop_event.wait(timeout=1.5 * attempt)

        self.request_ui_refresh("Sync failed (will retry next event)")

    def get_journal_dir(self) -> Optional[str]:
        jdir = (config.get_str("journaldir") or "").strip()
        if jdir and os.path.isdir(jdir):
            return jdir
        default_dir = getattr(config, "default_journal_dir", None)
        if default_dir and os.path.isdir(str(default_dir)):
            return str(default_dir)
        fallback = os.path.join(
            os.path.expanduser("~"),
            "Saved Games",
            "Frontier Developments",
            "Elite Dangerous",
        )
        return fallback if os.path.isdir(fallback) else None

    def sync_from_recent_journals(self) -> None:
        """Scan the latest Elite Dangerous journal logs off the UI thread and sync latest CarrierStats."""
        if not self.get_token():
            self.request_ui_refresh("Set token in Settings")
            return
        self.request_ui_refresh("Scanning journals...")

        def _scan() -> None:
            # If we already have a cached carrier_id from this session, we can still prefer fresh journal CarrierStats
            jdir = self.get_journal_dir()
            latest_stats: Optional[Dict[str, Any]] = None
            latest_cmdr: Optional[str] = None
            latest_system: Optional[str] = None
            latest_station: Optional[str] = None

            if jdir:
                try:
                    files: List[str] = [
                        os.path.join(jdir, f)
                        for f in os.listdir(jdir)
                        if f.startswith("Journal.") and f.endswith(".log")
                    ]
                    files.sort(key=lambda p: os.path.getmtime(p), reverse=True)
                    for fpath in files[:8]:
                        file_cmdr = None
                        file_sys = None
                        file_sta = None
                        try:
                            with open(fpath, "r", encoding="utf-8", errors="replace") as fh:
                                for line in fh:
                                    if (
                                        '"CarrierStats"' not in line
                                        and '"Commander"' not in line
                                        and '"LoadGame"' not in line
                                        and '"Docked"' not in line
                                        and '"Location"' not in line
                                        and '"Undocked"' not in line
                                    ):
                                        continue
                                    try:
                                        ev = json.loads(line)
                                    except Exception:
                                        continue
                                    et = ev.get("event")
                                    if et in ("Commander", "LoadGame") and ev.get("Name"):
                                        file_cmdr = ev.get("Name")
                                    elif et == "Location":
                                        file_sys = ev.get("StarSystem") or file_sys
                                        file_sta = ev.get("StationName") if ev.get("Docked") else None
                                    elif et == "Docked":
                                        file_sys = ev.get("StarSystem") or file_sys
                                        file_sta = ev.get("StationName")
                                    elif et == "Undocked":
                                        file_sta = None
                                    elif et == "CarrierStats":
                                        latest_stats = ev
                                        latest_cmdr = file_cmdr
                                        latest_system = file_sys
                                        latest_station = file_sta
                        except Exception as exc:
                            logger.warning("Failed reading journal %s: %s", fpath, exc)
                        if latest_stats is not None:
                            break
                except Exception as exc:
                    logger.warning("Journal directory scan failed: %s", exc)

            if latest_stats is not None:
                carrier_id = str(latest_stats.get("CarrierID") or "").strip()
                callsign = str(latest_stats.get("Callsign") or "").strip()
                name = str(latest_stats.get("Name") or "").strip()
                docked_here = bool(
                    latest_station
                    and callsign
                    and str(latest_station).strip().upper() == callsign.upper()
                )
                with self.lock:
                    if latest_cmdr:
                        self.carrier["commander"] = latest_cmdr
                    if carrier_id:
                        self.carrier["carrier_id"] = carrier_id
                    if callsign:
                        self.carrier["callsign"] = callsign
                    if name:
                        self.carrier["name"] = name
                    if docked_here and latest_system:
                        self.carrier["current_system"] = latest_system
                    carrier_system = self.carrier.get("current_system")
                    carrier_body = self.carrier.get("current_body")
                    self.state_dirty = True

                self.request_ui_refresh("Syncing carrier...")
                self.enqueue_sync(
                    {
                        "event": "CarrierStats",
                        "cmdr": latest_cmdr,
                        "player_system": latest_system,
                        "carrier_system": carrier_system,
                        "carrier_body": carrier_body,
                        "docked_on_carrier": docked_here,
                        "entry": latest_stats,
                    }
                )
                return

            self.request_ui_refresh("Open Carrier Management in-game")

        threading.Thread(target=_scan, name="OrnisJournalScan", daemon=True).start()

    def _worker_loop(self) -> None:
        while not self.stop_event.is_set():
            try:
                item = self.sync_queue.get(timeout=1.0)
            except queue.Empty:
                self.flush_state_if_dirty()
                continue

            if item is None:
                break

            try:
                self._send_with_retry(item)
            finally:
                self.sync_queue.task_done()
                self.flush_state_if_dirty()


_mgr = OrnisSyncManager()


def plugin_start3(plugin_dir: str) -> str:
    logger.info("OrnisSync v%s loaded from %s", PLUGIN_VERSION, plugin_dir)
    _mgr.load_state()
    _mgr.start_worker()
    _mgr.schedule_arrival_check()
    return PLUGIN_NAME


def plugin_stop() -> None:
    _mgr.stop_worker()


def plugin_prefs(parent: nb.Notebook, cmdr: str, is_beta: bool) -> Optional[tk.Frame]:
    frame = nb.Frame(parent)
    frame.columnconfigure(1, weight=1)

    _mgr.api_url_var = tk.StringVar(value=_mgr.get_api_url())
    _mgr.token_var = tk.StringVar(value=_mgr.get_token())

    nb.Label(
        frame,
        text=f"Ornis Fleet Carrier Sync (v{PLUGIN_VERSION})",
    ).grid(row=0, column=0, columnspan=3, padx=10, pady=(10, 4), sticky=tk.W)

    nb.Label(
        frame,
        text="Paste your Ornis Sync Token from your Ornis Commander Dashboard.\n"
        "Open Carrier Management in-game to verify ownership and sync automatically.\n"
        "Handles remote jumps and disconnect-before-arrival recovery automatically.",
    ).grid(row=1, column=0, columnspan=3, padx=10, pady=(0, 10), sticky=tk.W)

    nb.Label(frame, text="Ornis API URL").grid(row=2, column=0, padx=10, pady=4, sticky=tk.W)
    Entry(frame, textvariable=_mgr.api_url_var, width=48).grid(
        row=2, column=1, columnspan=2, padx=10, pady=4, sticky=tk.EW
    )

    nb.Label(frame, text="Sync Token").grid(row=3, column=0, padx=10, pady=4, sticky=tk.W)
    token_entry = Entry(frame, textvariable=_mgr.token_var, width=48, show="*")
    token_entry.grid(row=3, column=1, padx=10, pady=4, sticky=tk.EW)

    def toggle_token() -> None:
        if token_entry.cget("show") == "*":
            token_entry.config(show="")
            toggle_btn.config(text="Hide")
        else:
            token_entry.config(show="*")
            toggle_btn.config(text="Show")

    toggle_btn = ttk.Button(frame, text="Show", command=toggle_token)
    toggle_btn.grid(row=3, column=2, padx=(0, 10), pady=4, sticky=tk.W)

    return frame


def prefs_changed(cmdr: str, is_beta: bool) -> None:
    if _mgr.api_url_var is not None:
        url = _mgr.api_url_var.get().strip().rstrip("/")
        config.set(CFG_API_URL, url or DEFAULT_API_URL)
    if _mgr.token_var is not None:
        config.set(CFG_TOKEN, _mgr.token_var.get().strip())
    if hasattr(config, "save"):
        try:
            config.save()
        except Exception:
            pass
    if _mgr.get_token():
        _mgr.sync_from_recent_journals()
    else:
        _mgr.request_ui_refresh("No sync token")


def plugin_app(parent: tk.Frame) -> Optional[tk.Widget]:
    frame = tk.Frame(parent)
    frame.columnconfigure(1, weight=1)
    _mgr.app_frame = frame
    frame.bind(UI_UPDATE_EVENT, _mgr.apply_ui_refresh)

    tk.Label(frame, text="Ornis:").grid(row=0, column=0, sticky=tk.W)
    initial = "Ready" if _mgr.get_token() else "Set token in Settings"
    _mgr.status_text = initial
    _mgr.status_label = tk.Label(frame, text=initial)
    _mgr.status_label.grid(row=0, column=1, padx=(4, 4), sticky=tk.W)

    ttk.Button(frame, text="Sync", width=6, command=_mgr.sync_from_recent_journals).grid(
        row=0, column=2, sticky=tk.E
    )

    tk.Label(frame, text="Carrier:").grid(row=1, column=0, sticky=tk.W)
    _mgr.carrier_label = tk.Label(frame, text="No carrier synced yet")
    _mgr.carrier_label.grid(row=1, column=1, columnspan=2, padx=(4, 0), sticky=tk.W)

    tk.Label(frame, text="Location:").grid(row=2, column=0, sticky=tk.W)
    _mgr.location_label = tk.Label(frame, text="Location unknown")
    _mgr.location_label.grid(row=2, column=1, columnspan=2, padx=(4, 0), sticky=tk.W)

    _mgr.apply_ui_refresh()
    return frame


def capi_fleetcarrier(data: Any) -> None:
    """Authoritative Frontier CAPI carrier update (works remotely & after disconnect)."""
    if not isinstance(data, Mapping):
        return

    name_block = data.get("name") or {}
    callsign = name_block.get("callsign") if isinstance(name_block, Mapping) else None
    vanity = _decode_capi_vanity_name(
        name_block.get("vanityName") if isinstance(name_block, Mapping) else ""
    )
    market_block = data.get("market")
    market_id = market_block.get("id") if isinstance(market_block, Mapping) else None
    current_system = data.get("currentStarSystem")
    docking_access = data.get("dockingAccess")
    notorious = data.get("notoriousAccess")

    with _mgr.lock:
        if market_id:
            _mgr.carrier["carrier_id"] = str(market_id)
        if callsign:
            _mgr.carrier["callsign"] = str(callsign).strip()
        if vanity:
            _mgr.carrier["name"] = vanity
        if current_system:
            cur_sys = str(current_system).strip()
            _mgr.carrier["current_system"] = cur_sys
            pending = _mgr.carrier.get("pending_jump")
            if isinstance(pending, dict) and pending.get("target_system") == cur_sys:
                _mgr.carrier.pop("pending_jump", None)
                _mgr.cancel_arrival_timer()
        _mgr.state_dirty = True
        carrier_id = _mgr.carrier.get("carrier_id")
        cmdr = _mgr.carrier.get("commander")
        docked_here = bool(_mgr.carrier.get("docked_on_carrier", False))

    _mgr.request_ui_refresh()

    if carrier_id:
        _mgr.enqueue_sync(
            {
                "event": "CarrierCAPI",
                "cmdr": cmdr,
                "carrier_system": current_system,
                "docked_on_carrier": docked_here,
                "entry": {
                    "event": "CarrierCAPI",
                    "CarrierID": carrier_id,
                    "Callsign": callsign,
                    "Name": vanity or None,
                    "StarSystem": current_system,
                    "DockingAccess": docking_access,
                    "AllowNotorious": notorious if isinstance(notorious, bool) else None,
                },
            }
        )


def journal_entry(
    cmdr: str,
    is_beta: bool,
    system: Optional[str],
    station: Optional[str],
    entry: Dict[str, Any],
    state: Dict[str, Any],
) -> Optional[str]:
    if is_beta:
        return None

    # Fast O(1) exit before touching any lock or disk on unrelated journal events
    event = entry.get("event")
    if event not in HANDLED_EVENTS:
        return None

    with _mgr.lock:
        if cmdr and _mgr.carrier.get("commander") != cmdr:
            _mgr.carrier["commander"] = cmdr
            _mgr.state_dirty = True

    if event == "Undocked":
        with _mgr.lock:
            if _mgr.carrier.get("docked_on_carrier"):
                _mgr.carrier["docked_on_carrier"] = False
                _mgr.state_dirty = True
        return None

    if event in ("Location", "Docked"):
        is_docked = True if event == "Docked" else bool(entry.get("Docked", False))
        on_own_carrier = is_docked and _mgr.is_own_carrier(
            entry.get("MarketID"), entry.get("StationName")
        )

        with _mgr.lock:
            prev_docked = bool(_mgr.carrier.get("docked_on_carrier", False))
            if prev_docked != on_own_carrier:
                _mgr.carrier["docked_on_carrier"] = on_own_carrier
                _mgr.state_dirty = True

            if not on_own_carrier:
                return None

            star_sys = entry.get("StarSystem") or system
            body = entry.get("Body")
            if star_sys:
                _mgr.carrier["current_system"] = star_sys
            if body:
                _mgr.carrier["current_body"] = body
            pending = _mgr.carrier.get("pending_jump")
            if isinstance(pending, dict) and pending.get("target_system") == star_sys:
                _mgr.carrier.pop("pending_jump", None)
                _mgr.cancel_arrival_timer()
            _mgr.state_dirty = True
            cid = _mgr.carrier.get("carrier_id")
            cs = _mgr.carrier.get("callsign")
            cur_sys = _mgr.carrier.get("current_system")
            cur_body = _mgr.carrier.get("current_body")

        _mgr.request_ui_refresh()
        if cid and cur_sys:
            _mgr.enqueue_sync(
                {
                    "event": "CarrierLocation",
                    "cmdr": cmdr,
                    "carrier_system": cur_sys,
                    "carrier_body": cur_body,
                    "docked_on_carrier": True,
                    "entry": {
                        "event": "CarrierLocation",
                        "CarrierID": cid,
                        "Callsign": cs,
                        "StarSystem": cur_sys,
                        "SystemAddress": entry.get("SystemAddress"),
                        "Body": cur_body,
                        "StarPos": entry.get("StarPos"),
                    },
                }
            )
        return None

    if event == "CarrierStats":
        carrier_id = str(entry.get("CarrierID") or "").strip()
        callsign = str(entry.get("Callsign") or "").strip()
        name = str(entry.get("Name") or "").strip()
        docked_here = bool(
            station and callsign and station.strip().upper() == callsign.upper()
        )

        with _mgr.lock:
            if carrier_id:
                _mgr.carrier["carrier_id"] = carrier_id
            if callsign:
                _mgr.carrier["callsign"] = callsign
            if name:
                _mgr.carrier["name"] = name
            _mgr.carrier["docked_on_carrier"] = docked_here
            if docked_here and system:
                _mgr.carrier["current_system"] = system
            carrier_system = _mgr.carrier.get("current_system")
            carrier_body = _mgr.carrier.get("current_body")
            _mgr.state_dirty = True

        _mgr.request_ui_refresh()
        _mgr.enqueue_sync(
            {
                "event": event,
                "cmdr": cmdr,
                "player_system": system,
                "carrier_system": carrier_system,
                "carrier_body": carrier_body,
                "docked_on_carrier": docked_here,
                "entry": entry,
            }
        )
        return None

    if event == "CarrierJumpRequest":
        target_system = entry.get("SystemName")
        target_sys_addr = entry.get("SystemAddress")
        target_body = entry.get("Body")
        dep_time = entry.get("DepartureTime")

        with _mgr.lock:
            if entry.get("CarrierID"):
                _mgr.carrier["carrier_id"] = str(entry["CarrierID"]).strip()
            _mgr.carrier["pending_jump"] = {
                "target_system": target_system,
                "target_system_address": target_sys_addr,
                "target_body": target_body,
                "departure_time": dep_time,
            }
            carrier_system = _mgr.carrier.get("current_system")
            carrier_body = _mgr.carrier.get("current_body")
            docked_here = bool(_mgr.carrier.get("docked_on_carrier", False))
            _mgr.state_dirty = True

        _mgr.schedule_arrival_check()
        _mgr.request_ui_refresh()
        _mgr.enqueue_sync(
            {
                "event": event,
                "cmdr": cmdr,
                "player_system": system,
                "carrier_system": carrier_system,
                "carrier_body": carrier_body,
                "docked_on_carrier": docked_here,
                "entry": entry,
            }
        )
        return None

    if event == "CarrierJumpCancelled":
        _mgr.cancel_arrival_timer()
        with _mgr.lock:
            if entry.get("CarrierID"):
                _mgr.carrier["carrier_id"] = str(entry["CarrierID"]).strip()
            cancelled_target = (_mgr.carrier.get("pending_jump") or {}).get("target_system")
            _mgr.carrier.pop("pending_jump", None)
            carrier_system = _mgr.carrier.get("current_system")
            carrier_body = _mgr.carrier.get("current_body")
            docked_here = bool(_mgr.carrier.get("docked_on_carrier", False))
            _mgr.state_dirty = True

        _mgr.request_ui_refresh()
        enriched_entry = dict(entry)
        if cancelled_target and "SystemName" not in enriched_entry:
            enriched_entry["SystemName"] = cancelled_target
        _mgr.enqueue_sync(
            {
                "event": event,
                "cmdr": cmdr,
                "player_system": system,
                "carrier_system": carrier_system,
                "carrier_body": carrier_body,
                "docked_on_carrier": docked_here,
                "entry": enriched_entry,
            }
        )
        return None

    if event == "CarrierJump":
        if not _mgr.is_own_carrier(entry.get("MarketID"), entry.get("StationName")):
            return None

        _mgr.cancel_arrival_timer()
        arrived_system = entry.get("StarSystem")
        arrived_body = entry.get("Body")

        with _mgr.lock:
            if arrived_system:
                _mgr.carrier["current_system"] = arrived_system
            if arrived_body:
                _mgr.carrier["current_body"] = arrived_body
            _mgr.carrier["docked_on_carrier"] = True
            _mgr.carrier.pop("pending_jump", None)
            _mgr.state_dirty = True

        _mgr.request_ui_refresh()
        _mgr.enqueue_sync(
            {
                "event": event,
                "cmdr": cmdr,
                "player_system": system,
                "carrier_system": arrived_system,
                "carrier_body": arrived_body,
                "docked_on_carrier": True,
                "entry": entry,
            }
        )
        return None

    if event in ("CarrierDockingPermission", "CarrierNameChange"):
        with _mgr.lock:
            if entry.get("CarrierID"):
                _mgr.carrier["carrier_id"] = str(entry["CarrierID"]).strip()
            if event == "CarrierNameChange":
                if entry.get("Name"):
                    _mgr.carrier["name"] = str(entry["Name"]).strip()
                if entry.get("Callsign"):
                    _mgr.carrier["callsign"] = str(entry["Callsign"]).strip()
            carrier_system = _mgr.carrier.get("current_system")
            carrier_body = _mgr.carrier.get("current_body")
            docked_here = bool(_mgr.carrier.get("docked_on_carrier", False))
            _mgr.state_dirty = True

        _mgr.request_ui_refresh()
        _mgr.enqueue_sync(
            {
                "event": event,
                "cmdr": cmdr,
                "player_system": system,
                "carrier_system": carrier_system,
                "carrier_body": carrier_body,
                "docked_on_carrier": docked_here,
                "entry": entry,
            }
        )
        return None

    return None
