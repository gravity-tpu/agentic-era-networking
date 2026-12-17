#!/usr/bin/env python3
"""
Jetson Orin Nano Super — Roboco Panini Case OLED Telemetry Daemon
Autonomous 6-Screen Rotational Hardware Monitor + Live AGY Pure Wave Takeover

Hardware Substrates:
- NVIDIA Jetson Orin Nano Super (67 TOPS Ampere Architecture)
- 0.96" I2C 128x64 Monochrome OLED Display (SSD1306) on I2C Bus 7 (0x3c)
- Raspberry Pi 5 (`rpi-hailo`) with 26 TOPS Hailo-8 M.2 NPU
- Dual Raspberry Pi 3B+ Adversarial SDN Nodes (`agentic-node-01`, `agentic-node-02`)
- Northbound Networks Zodiac FX OpenFlow Switch
- Mac Workstation (`workstation-agent`) reporting repo-agnostic local `agy` operations

Governing Council Invariants:
- Dean Invariant: Monosecond/nanosecond monotonic clocks (`time.monotonic_ns()`), 1 Hz HTTP poll
  decoupled from 10 FPS local I2C animation loop
- Ghemawat Invariant: Radical simplicity, zero external bloat, graceful fallback
- Anti-Simulation Law (Invariant 6): Physical truth provenance — zero fabricated counters;
  preempts rotation only when live workstation telemetry confirms an active local `agy` run
"""

import sys
sys.path.insert(0, "/home/zodiac/.local/lib/python3.10/site-packages")

import json
import math
import os
import socket
import threading
import time
import urllib.parse
import urllib.request
from PIL import Image, ImageDraw, ImageFont

try:
    import psutil
except ImportError:
    psutil = None

# Hardware & Display Constants
I2C_BUS = 7
OLED_ADDR = 0x3c
WIDTH = 128
HEIGHT = 64
CYCLE_INTERVAL_SEC = 15
CYCLE_INTERVAL_NS = CYCLE_INTERVAL_SEC * 1_000_000_000
NUM_PAGES = 6
TELEMETRY_FETCH_TIMEOUT_SEC = 1.0
WORKSTATION_AGY_TIMEOUT_SEC = 0.40
TELEMETRY_POLL_INTERVAL_NS = 1_000_000_000  # 1 Hz background HTTP poll off the render thread
IDLE_FRAME_INTERVAL_SEC = 1.0
BRIDGE_ENDPOINT = "http://localhost:3003/api/zodiac?summary=1"

# Configurable bounded damping, frame rate & polarity behavior (Invariant 5)
def _parse_bounded_int_env(name, default, min_val, max_val):
    raw = os.environ.get(name, "").strip()
    if raw.isdigit():
        val = int(raw)
        return max(min_val, min(max_val, val))
    return default

AGY_TARGET_FPS = _parse_bounded_int_env("OLED_AGY_FPS", 25, 10, 40)
AGY_FRAME_BUDGET_NS = 1_000_000_000 // AGY_TARGET_FPS
AGY_PHASE_UNITS_PER_SEC = 10.0  # Preserves calm wave velocity while rendering at 25 FPS

OLED_AGY_HOLD_SEC = _parse_bounded_int_env("OLED_AGY_HOLD_SEC", 3, 0, 15)
OLED_AGY_HOLD_NS = OLED_AGY_HOLD_SEC * 1_000_000_000
OLED_AGY_INVERT_MODE = os.environ.get("OLED_AGY_INVERT", "flash").strip().lower()
if OLED_AGY_INVERT_MODE not in ("flash", "always", "off"):
    OLED_AGY_INVERT_MODE = "flash"

TOOL_SHORT_LABELS = {
    "run_command": "run_cmd",
    "read_file": "read",
    "edit_file": "edit",
    "write_file": "write",
    "run_workflow": "workflow",
    "invoke_subagent": "subagent",
    "manage_subagents": "subagent",
    "search_web": "web",
    "search_marketplace": "market",
    "update_steps": "plan",
    "update_focus": "focus",
    "call_mcp_tool": "mcp",
    "ask_question": "prompt",
}

# Crisp 6x8 1-bit lightning bolt bitmap for the Pure Wave header
BOLT_BITMAP_6X8 = (
    0b000110,
    0b001100,
    0b011000,
    0b111111,
    0b000110,
    0b001100,
    0b011000,
    0b010000,
)


def sanitize_ascii(val, max_len=24):
    if not isinstance(val, str):
        return ""
    cleaned = "".join(ch for ch in val if " " <= ch <= "~" and ch not in ("\r", "\n", "\t")).strip()
    return cleaned[:max_len]


class AsyncTelemetryPoller:
    """
    Decouples blocking HTTP / Tailscale / sysfs polling from the 25 FPS I2C OLED render loop.
    The render thread reads the latest snapshot pointer in O(1) (<5 microseconds) and NEVER
    stalls on network or filesystem I/O, eliminating the 1 Hz hitch completely.
    """

    def __init__(self, fetch_fn=None, interval_ns=TELEMETRY_POLL_INTERVAL_NS):
        self._fetch_fn = fetch_fn or fetch_telemetry_snapshot
        self._interval_ns = max(100_000_000, int(interval_ns))
        self._lock = threading.Lock()
        self._latest = None
        self._stop_event = threading.Event()
        self._thread = None

    def start(self, initial_snapshot=None):
        if initial_snapshot is not None:
            with self._lock:
                self._latest = initial_snapshot
        else:
            with self._lock:
                self._latest = self._fetch_fn()
        self._thread = threading.Thread(target=self._loop, name="oled-telemetry-poller", daemon=True)
        self._thread.start()

    def _loop(self):
        next_deadline_ns = time.monotonic_ns() + self._interval_ns
        while not self._stop_event.is_set():
            now_ns = time.monotonic_ns()
            wait_ns = next_deadline_ns - now_ns
            if wait_ns > 0:
                if self._stop_event.wait(timeout=wait_ns / 1_000_000_000.0):
                    break
            try:
                snap = self._fetch_fn()
                with self._lock:
                    self._latest = snap
            except Exception as err:
                sys.stderr.write(f"[oled-daemon] Background telemetry poll error: {err}\n")
            now_ns = time.monotonic_ns()
            next_deadline_ns = max(now_ns + 50_000_000, next_deadline_ns + self._interval_ns)

    def latest(self):
        with self._lock:
            return self._latest

    def stop(self):
        self._stop_event.set()
        if self._thread is not None and self._thread.is_alive():
            self._thread.join(timeout=0.5)


class AgyHoldController:
    """
    Monotonic hold/hysteresis controller (Invariants 2 & 5).
    Prevents sub-second gaps between back-to-back agent steps from flickering the OLED,
    while guaranteeing deterministic expiry back to the 6-screen telemetry rotation.
    """

    def __init__(self, hold_ns=OLED_AGY_HOLD_NS):
        self.hold_ns = max(0, int(hold_ns))
        self._active = False
        self._last_active_ns = 0
        self._cached_view = None
        self._anchor_elapsed_sec = 0
        self._anchor_ns = 0

    def update(self, metrics, now_ns=None):
        if now_ns is None:
            now_ns = time.monotonic_ns()

        is_live = bool(metrics.get("agy_active"))
        if is_live:
            just_activated = not self._active
            self._active = True
            self._last_active_ns = now_ns
            reported_elapsed = max(0, int(metrics.get("agy_elapsed_sec", 0) or 0))
            self._anchor_elapsed_sec = reported_elapsed
            self._anchor_ns = now_ns
            self._cached_view = {
                "agy_active": True,
                "agy_mode": metrics.get("agy_mode", "thinking") or "thinking",
                "agy_agents": max(1, int(metrics.get("agy_agents", 1) or 1)),
                "agy_repo": metrics.get("agy_repo", "local") or "local",
                "agy_detail": metrics.get("agy_detail", "thinking") or "thinking",
                "agy_elapsed_sec": reported_elapsed,
            }
            return True, just_activated

        if self._active and self.hold_ns > 0 and (now_ns - self._last_active_ns) <= self.hold_ns:
            return True, False

        self._active = False
        self._cached_view = None
        return False, False

    def current_agy_metrics(self, fallback_metrics, now_ns=None):
        if now_ns is None:
            now_ns = time.monotonic_ns()
        if not self._cached_view:
            return fallback_metrics
        delta_sec = max(0, int((now_ns - self._anchor_ns) // 1_000_000_000))
        out = dict(self._cached_view)
        out["agy_elapsed_sec"] = self._anchor_elapsed_sec + delta_sec
        return out


def format_elapsed_timer(elapsed_sec):
    secs = max(0, int(elapsed_sec or 0))
    if secs >= 3600:
        h = min(99, secs // 3600)
        m = (secs % 3600) // 60
        return f"{h:02d}h{m:02d}"
    m = secs // 60
    s = secs % 60
    return f"{m:02d}:{s:02d}"


def format_agy_screen_text(metrics):
    """
    Formats Pure Wave header & footer strings strictly bounded for 128px width
    (DejaVuSansMono 10pt = ~6px/char -> 21 chars max across 128px).
    """
    mode = str(metrics.get("agy_mode", "thinking") or "thinking")
    agents = max(1, int(metrics.get("agy_agents", 1) or 1))
    elapsed_str = format_elapsed_timer(metrics.get("agy_elapsed_sec", 0))

    if agents > 1:
        hdr_left = f"AGY {agents}x"
    elif mode == "workflow":
        hdr_left = "AGY FLOW"
    else:
        hdr_left = "AGY"

    raw_repo = sanitize_ascii(metrics.get("agy_repo", "local"), 24) or "local"
    raw_detail = sanitize_ascii(metrics.get("agy_detail", mode), 24) or mode
    action = TOOL_SHORT_LABELS.get(raw_detail, raw_detail)

    if mode == "workflow" and action in ("thinking", "tool"):
        action = "workflow"

    action = action[:10]
    sep = " \u00b7 "  # " · " (3 chars)
    max_repo_len = max(4, 21 - len(sep) - len(action))
    repo = raw_repo[:max_repo_len]
    footer = f"{repo}{sep}{action}"[:21]
    return hdr_left, elapsed_str, footer


def compute_pure_wave_points(mode, tick):
    """
    Computes deterministic 1-bit pixel coordinates for the Pure Wave (Concept 1) view.
    All y coordinates are strictly clamped to [14, 48] so a 2px stroke stays inside [14, 49],
    never colliding with the top banner (0..12) or bottom caption (50..62).
    """
    mid_y = 31
    primary = []
    secondary = []
    t = float(tick)

    for x in range(WIDTH):
        env = math.sin((x / 127.0) * math.pi)
        if mode == "thinking":
            raw_y = mid_y + math.sin(x * 0.08 - t * 0.25) * 10.0 * env
        elif mode == "workflow":
            raw_y = mid_y + math.sin(x * 0.11 - t * 0.45) * 11.0 * env
            if x % 2 == 0:
                comp_y = int(round(mid_y - math.sin(x * 0.11 - t * 0.45) * 9.0 * env))
                comp_y = max(14, min(48, comp_y))
                secondary.append((x, comp_y))
        else:
            # 'tool' mode: energetic dual-harmonic pulse wave
            raw_y = mid_y + (
                math.sin(x * 0.16 - t * 0.55) * 9.0
                + math.sin(x * 0.31 + t * 0.30) * 4.0
            ) * env

        y = max(14, min(48, int(round(raw_y))))
        primary.append((x, y))

    return primary, secondary


def draw_agy_pure_wave(draw, metrics, tick, font):
    """Renders Concept 1 (Pure Wave) onto a 128x64 1-bit PIL ImageDraw canvas."""
    draw.rectangle((0, 0, WIDTH, HEIGHT), outline=0, fill=0)

    # Inverted top banner (0..12)
    draw.rectangle((0, 0, 127, 12), fill=1)
    for r_idx, row_bits in enumerate(BOLT_BITMAP_6X8):
        for c_idx in range(6):
            if (row_bits >> (5 - c_idx)) & 1:
                draw.point((3 + c_idx, 2 + r_idx), fill=0)

    hdr_left, hdr_right, footer = format_agy_screen_text(metrics)
    draw.text((12, 0), hdr_left, font=font, fill=0)
    right_x = max(72, 126 - len(hdr_right) * 6)
    draw.text((right_x, 0), hdr_right, font=font, fill=0)

    # Edge-to-edge 2px smooth Pure Wave on pure-black middle canvas
    mode = str(metrics.get("agy_mode", "thinking") or "thinking")
    primary, secondary = compute_pure_wave_points(mode, tick)

    for px, py in secondary:
        draw.point((px, py), fill=1)

    prev_x, prev_y = primary[0]
    for x, y in primary[1:]:
        draw.line((prev_x, prev_y, x, y), fill=1)
        draw.line((prev_x, prev_y + 1, x, y + 1), fill=1)
        prev_x, prev_y = x, y

    # Single clean bottom caption
    draw.text((2, 50), footer, font=font, fill=1)


def fetch_workstation_agy_fallback(endpoint):
    """
    Direct query to the Mac workstation-agent (/api/hardware) using the endpoint URL
    already discovered by the local Zodiac bridge, used seamlessly when the running
    bridge binary predates the agyActivity field. Validates live_hardware provenance.
    """
    if not isinstance(endpoint, str) or not endpoint.strip():
        return {}
    parsed = urllib.parse.urlparse(endpoint.strip())
    if parsed.scheme != "http" or not parsed.netloc:
        return {}
    url = f"http://{parsed.netloc}/api/hardware"
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "OLED-Daemon"})
        with urllib.request.urlopen(req, timeout=WORKSTATION_AGY_TIMEOUT_SEC) as res:
            payload = json.loads(res.read().decode())
            if payload.get("source") != "live_hardware":
                return {}
            hw = payload.get("hardware")
            if not isinstance(hw, dict) or hw.get("detected") is not True:
                return {}
            agy = hw.get("agyActivity")
            return agy if isinstance(agy, dict) else {}
    except Exception as err:
        sys.stderr.write(f"[oled-daemon] Workstation agy fallback query failed ({err})\n")
        return {}


def fetch_telemetry_snapshot():
    """
    Fetch aggregated telemetry snapshot from local Zodiac Bridge Server (:3003).
    Requests summary=1 to exclude rolling timeSeries arrays for fast O(1) response.
    Falls back to local sysfs and psutil if the bridge is unreachable or times out.
    """
    try:
        req = urllib.request.Request(BRIDGE_ENDPOINT, headers={"User-Agent": "OLED-Daemon"})
        with urllib.request.urlopen(req, timeout=TELEMETRY_FETCH_TIMEOUT_SEC) as res:
            data = json.loads(res.read().decode())
            return parse_bridge_data(data, allow_workstation_fallback=True)
    except Exception as e:
        sys.stderr.write(f"[oled-daemon] Bridge unreachable ({e}), falling back to sysfs\n")

    return parse_local_sysfs()


def parse_bridge_data(data, allow_workstation_fallback=False):
    jetson = data.get("jetson", {}) or {}
    temps = jetson.get("temperatures", {}) or {}
    power = jetson.get("powerMw", {}) or {}
    rpi5 = data.get("rpi5", {}) or {}
    rpi3_1 = data.get("rpi3_1", {}) or {}
    rpi3_2 = data.get("rpi3_2", {}) or {}
    ports = data.get("ports", []) or []
    workstation = data.get("workstation", {}) or {}

    wifi_ip, eth_ip = get_local_ips()
    load = os.getloadavg()[0]
    uptime_str = jetson.get("uptime", get_uptime_fallback())

    default_cpu = psutil.cpu_percent(interval=None) if psutil is not None else 0.0
    cpu_pct = float(jetson.get("cpuUtilizationPct", default_cpu) or 0.0)
    ram_used_g = float(int(jetson.get("ramUsedBytes", 0) or 0)) / (1024**3)
    ram_tot_g = float(int(jetson.get("ramTotalBytes", 8 * 1024**3) or (8 * 1024**3))) / (1024**3)
    ram_pct = int((ram_used_g / ram_tot_g * 100)) if ram_tot_g > 0 else 0

    nvme_used_g = float(int(jetson.get("nvmeUsedBytes", 0) or 0)) / (1024**3)
    nvme_tot_g = float(int(jetson.get("nvmeTotalBytes", 500 * 1024**3) or (500 * 1024**3))) / (1024**3)
    nvme_pct = int((nvme_used_g / nvme_tot_g * 100)) if nvme_tot_g > 0 else 0

    cpu_c = float(temps.get("cpuC", 0) or 0)
    gpu_c = float(temps.get("gpuC", 0) or 0)
    soc_c = float(temps.get("socC", 0) or 0)
    tj_c = float(temps.get("junctionC", 0) or 0)

    vdd_in_w = float(int(power.get("vddIn", 0) or 0)) / 1000.0
    gpu_rail_w = float(int(power.get("vddCpuGpuCv", 0) or 0)) / 1000.0

    gpu_load, gpu_freq_mhz = get_gpu_sysfs()

    # RPi 5 + Hailo-8 Telemetry
    def fmt_temp(val):
        return f"{val:.1f}°C" if (isinstance(val, (int, float)) and not isinstance(val, bool)) else "--°C"

    rpi5_online = bool(rpi5 and rpi5.get("status") == "online")
    rpi5_status = "ONLINE" if rpi5_online else "OFFLINE"
    rpi5_temp_raw = rpi5.get("temperatures", {}).get("cpuC") if (rpi5 and rpi5_online) else None
    rpi5_temp_str = fmt_temp(rpi5_temp_raw)

    hailo = rpi5.get("hailo", {}) if (rpi5 and rpi5_online) else {}
    hailo_status = "ONLINE" if (rpi5_online and str(hailo.get("status", "")).lower() == "online") else "OFFLINE"
    hailo_temp_raw = rpi5.get("temperatures", {}).get("hailoTs0C") if (rpi5 and rpi5_online) else None
    hailo_temp_str = fmt_temp(hailo_temp_raw)
    hailo_rate = int(hailo.get("inferencesPerSecond", 0) or 0) if rpi5_online else 0
    hailo_lat_ms = int(hailo.get("avgInferenceLatencyMs", 0) or 0) if rpi5_online else 0

    # RPi 3 Nodes Telemetry
    node1_online = bool(rpi3_1 and rpi3_1.get("status") == "online")
    node1_status = "ONLINE" if node1_online else "OFFLINE"
    node1_temp_raw = rpi3_1.get("silicon", {}).get("cpuTempC") if rpi3_1 else None
    node1_temp_str = fmt_temp(node1_temp_raw)

    node2_online = bool(rpi3_2 and rpi3_2.get("status") == "online")
    node2_status = "ONLINE" if node2_online else "OFFLINE"
    node2_temp_raw = rpi3_2.get("silicon", {}).get("cpuTempC") if rpi3_2 else None
    node2_temp_str = fmt_temp(node2_temp_raw)

    up_ports = [f"P{p.get('port')}" for p in ports if p.get("status") == "UP"]
    zodiac_str = " ".join(up_ports) + " UP" if up_ports else "NO PORTS UP"

    # Workstation Repo-Agnostic AGY Activity (Invariant 3 & 6: requires live detected workstation)
    ws_detected = bool(workstation.get("detected") is True)
    raw_agy = workstation.get("agyActivity") if ws_detected else None
    if ws_detected and not isinstance(raw_agy, dict) and allow_workstation_fallback:
        raw_agy = fetch_workstation_agy_fallback(workstation.get("endpoint"))
    agy = raw_agy if isinstance(raw_agy, dict) else {}
    agy_active = bool(ws_detected and agy.get("active") is True)
    agy_mode_raw = str(agy.get("mode", "idle") or "idle")
    agy_mode = agy_mode_raw if agy_mode_raw in ("thinking", "tool", "workflow") else "thinking"
    agy_agents = max(1, int(agy.get("activeAgents", 1) or 1)) if agy_active else 0
    agy_repo = sanitize_ascii(agy.get("repo", ""), 24) if agy_active else ""
    agy_detail = sanitize_ascii(agy.get("detail", ""), 24) if agy_active else ""
    agy_elapsed_sec = max(0, int(agy.get("elapsedSec", 0) or 0)) if agy_active else 0

    return {
        "wifi_ip": wifi_ip,
        "eth_ip": eth_ip,
        "uptime": uptime_str,
        "load": load,
        "cpu_pct": cpu_pct,
        "ram_used_g": ram_used_g,
        "ram_tot_g": ram_tot_g,
        "ram_pct": ram_pct,
        "nvme_used_g": nvme_used_g,
        "nvme_tot_g": nvme_tot_g,
        "nvme_pct": nvme_pct,
        "cpu_c": cpu_c,
        "gpu_c": gpu_c,
        "soc_c": soc_c,
        "tj_c": tj_c,
        "power_w": vdd_in_w,
        "gpu_rail_w": gpu_rail_w,
        "gpu_load": gpu_load,
        "gpu_freq_mhz": gpu_freq_mhz,
        "rpi5_status": rpi5_status,
        "rpi5_temp_str": rpi5_temp_str,
        "hailo_status": hailo_status,
        "hailo_temp_str": hailo_temp_str,
        "hailo_rate": hailo_rate,
        "hailo_lat_ms": hailo_lat_ms,
        "node1_status": node1_status,
        "node1_temp_str": node1_temp_str,
        "node2_status": node2_status,
        "node2_temp_str": node2_temp_str,
        "zodiac_str": zodiac_str,
        "agy_active": agy_active,
        "agy_mode": agy_mode if agy_active else "idle",
        "agy_agents": agy_agents,
        "agy_repo": agy_repo,
        "agy_detail": agy_detail,
        "agy_elapsed_sec": agy_elapsed_sec,
    }


def get_gpu_sysfs():
    gpu_load = 0.0
    gpu_freq_mhz = 306
    try:
        with open("/sys/devices/platform/bus@0/17000000.gpu/load", "r") as f:
            val = int(f.read().strip())
            gpu_load = val / 10.0 if val > 100 else float(val)
    except Exception as e:
        if not isinstance(e, FileNotFoundError):
            sys.stderr.write(f"[oled-daemon] GPU load read failed: {e}\n")
    try:
        with open("/sys/class/devfreq/17000000.gpu/cur_freq", "r") as f:
            gpu_freq_mhz = int(f.read().strip()) // 1000000
    except Exception as e:
        if not isinstance(e, FileNotFoundError):
            sys.stderr.write(f"[oled-daemon] GPU freq read failed: {e}\n")
    return gpu_load, gpu_freq_mhz


def get_local_ips():
    wifi_ip, eth_ip = "Offline", "Unlinked"
    if psutil is None:
        return wifi_ip, eth_ip
    try:
        for iface, addrs in psutil.net_if_addrs().items():
            for addr in addrs:
                if addr.family == socket.AF_INET and not addr.address.startswith("127."):
                    if iface.startswith(("wlan", "wlP")):
                        wifi_ip = addr.address
                    elif iface.startswith(("eth", "en")):
                        eth_ip = addr.address
    except Exception as e:
        sys.stderr.write(f"[oled-daemon] Network interface read failed: {e}\n")
    return wifi_ip, eth_ip


def get_uptime_fallback():
    try:
        with open("/proc/uptime", "r") as f:
            total_sec = int(float(f.readline().split()[0]))
            h = total_sec // 3600
            m = (total_sec % 3600) // 60
            s = total_sec % 60
            return f"{h:02d}:{m:02d}:{s:02d}"
    except Exception as e:
        if not isinstance(e, FileNotFoundError):
            sys.stderr.write(f"[oled-daemon] Uptime fallback read failed: {e}\n")
        return "00:00:00"


def parse_local_sysfs():
    wifi_ip, eth_ip = get_local_ips()
    uptime_str = get_uptime_fallback()
    load = os.getloadavg()[0]

    if psutil is not None:
        cpu_pct = psutil.cpu_percent(interval=None)
        vm = psutil.virtual_memory()
        ram_used_g = vm.used / (1024**3)
        ram_tot_g = vm.total / (1024**3)
        ram_pct = int(vm.percent)

        du = psutil.disk_usage("/")
        nvme_used_g = du.used / (1024**3)
        nvme_tot_g = du.total / (1024**3)
        nvme_pct = int(du.percent)
    else:
        cpu_pct = 0.0
        ram_used_g = ram_tot_g = 0.0
        ram_pct = 0
        nvme_used_g = nvme_tot_g = 0.0
        nvme_pct = 0

    def read_tz(idx):
        try:
            with open(f"/sys/class/thermal/thermal_zone{idx}/temp", "r") as f:
                return round(int(f.read().strip()) / 1000.0, 1)
        except Exception:
            return 0.0

    cpu_c = read_tz(0)
    gpu_c = read_tz(1)
    soc_c = read_tz(5)
    tj_c = read_tz(8)

    gpu_rail_w = 0.0
    try:
        with open("/sys/class/hwmon/hwmon1/in2_input", "r") as f1, open("/sys/class/hwmon/hwmon1/curr2_input", "r") as f2:
            gpu_rail_w = (int(f1.read().strip()) * int(f2.read().strip())) / 1000000.0
    except Exception as e:
        if not isinstance(e, FileNotFoundError):
            sys.stderr.write(f"[oled-daemon] GPU rail power read failed: {e}\n")

    gpu_load, gpu_freq_mhz = get_gpu_sysfs()

    return {
        "wifi_ip": wifi_ip,
        "eth_ip": eth_ip,
        "uptime": uptime_str,
        "load": load,
        "cpu_pct": cpu_pct,
        "ram_used_g": ram_used_g,
        "ram_tot_g": ram_tot_g,
        "ram_pct": ram_pct,
        "nvme_used_g": nvme_used_g,
        "nvme_tot_g": nvme_tot_g,
        "nvme_pct": nvme_pct,
        "cpu_c": cpu_c,
        "gpu_c": gpu_c,
        "soc_c": soc_c,
        "tj_c": tj_c,
        "power_w": 0.0,
        "gpu_rail_w": gpu_rail_w,
        "gpu_load": gpu_load,
        "gpu_freq_mhz": gpu_freq_mhz,
        # local-only fallback cannot observe remote nodes; always OFFLINE by design (Invariant 6)
        "rpi5_status": "OFFLINE",
        "rpi5_temp_str": "--°C",
        "hailo_status": "OFFLINE",
        "hailo_temp_str": "--°C",
        "hailo_rate": 0,
        "hailo_lat_ms": 0,
        "node1_status": "OFFLINE",
        "node1_temp_str": "--°C",
        "node2_status": "OFFLINE",
        "node2_temp_str": "--°C",
        "zodiac_str": "Offline",
        "agy_active": False,
        "agy_mode": "idle",
        "agy_agents": 0,
        "agy_repo": "",
        "agy_detail": "",
        "agy_elapsed_sec": 0,
    }


def _safe_set_invert(display, flag):
    try:
        display.invert(bool(flag))
    except Exception as err:
        sys.stderr.write(f"[oled-daemon] display.invert({flag}) warning: {err}\n")


def main():
    try:
        import board
        import busio
        import adafruit_ssd1306

        i2c = busio.I2C(board.SCL, board.SDA)
        display = adafruit_ssd1306.SSD1306_I2C(WIDTH, HEIGHT, i2c, addr=OLED_ADDR)
    except Exception as e:
        print(f"I2C initialization error: {e}")
        sys.exit(1)

    display.fill(0)
    _safe_set_invert(display, False)
    display.show()

    image = Image.new("1", (WIDTH, HEIGHT))
    draw = ImageDraw.Draw(image)

    try:
        font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf", 10)
    except IOError:
        font = ImageFont.load_default()

    page = 0
    now_ns = time.monotonic_ns()
    last_cycle_ns = now_ns
    wave_origin_ns = now_ns

    poller = AsyncTelemetryPoller(fetch_fn=fetch_telemetry_snapshot, interval_ns=TELEMETRY_POLL_INTERVAL_NS)
    poller.start()

    hold_ctrl = AgyHoldController(hold_ns=OLED_AGY_HOLD_NS)
    flash_frames_remaining = 0
    current_inverted = False

    print(
        f"6-screen OLED telemetry daemon active (cycling every {CYCLE_INTERVAL_SEC}s; "
        f"AGY Pure Wave takeover @{AGY_TARGET_FPS}fps, async 1Hz poller, invert={OLED_AGY_INVERT_MODE}, hold={OLED_AGY_HOLD_SEC}s)..."
    )

    while True:
        try:
            frame_start_ns = time.monotonic_ns()
            metrics = poller.latest()
            show_agy, just_activated = hold_ctrl.update(metrics, now_ns=frame_start_ns)

            if show_agy:
                if just_activated:
                    wave_origin_ns = frame_start_ns
                    if OLED_AGY_INVERT_MODE == "flash":
                        flash_frames_remaining = 3

                want_invert = (
                    OLED_AGY_INVERT_MODE == "always"
                    or (OLED_AGY_INVERT_MODE == "flash" and flash_frames_remaining > 0)
                )
                if flash_frames_remaining > 0:
                    flash_frames_remaining -= 1

                if want_invert != current_inverted:
                    _safe_set_invert(display, want_invert)
                    current_inverted = want_invert

                agy_view = hold_ctrl.current_agy_metrics(metrics, now_ns=frame_start_ns)
                phase_t = ((frame_start_ns - wave_origin_ns) / 1_000_000_000.0) * AGY_PHASE_UNITS_PER_SEC
                draw_agy_pure_wave(draw, agy_view, phase_t, font)
                display.image(image)
                display.show()

                # Monotonic deadline frame pacing: subtract actual PIL + I2C transfer time
                elapsed_frame_ns = time.monotonic_ns() - frame_start_ns
                remaining_ns = AGY_FRAME_BUDGET_NS - elapsed_frame_ns
                if remaining_ns > 0:
                    time.sleep(remaining_ns / 1_000_000_000.0)
                continue

            # Ensure polarity is restored when returning to idle 6-screen telemetry rotation
            if current_inverted:
                _safe_set_invert(display, False)
                current_inverted = False
            flash_frames_remaining = 0

            if (frame_start_ns - last_cycle_ns) >= CYCLE_INTERVAL_NS:
                page = (page + 1) % NUM_PAGES
                last_cycle_ns = frame_start_ns

            # Clear buffer
            draw.rectangle((0, 0, WIDTH, HEIGHT), outline=0, fill=0)

            # Draw Inverted Header Bar
            draw.rectangle((0, 0, 127, 12), fill=1)

            if page == 0:
                # Screen 1: Network & Host
                draw.text((2, 0), "NET & HOST", font=font, fill=0)
                draw.text((104, 0), "1/6", font=font, fill=0)
                draw.text((1, 15), f"WiFi: {metrics['wifi_ip']}", font=font, fill=1)
                draw.text((1, 31), f"Eth:  {metrics['eth_ip']}", font=font, fill=1)
                draw.text((1, 47), f"Up:{metrics['uptime']} L:{metrics['load']:.2f}", font=font, fill=1)

            elif page == 1:
                # Screen 2: Compute & Memory
                draw.text((2, 0), "CPU & RAM", font=font, fill=0)
                draw.text((104, 0), "2/6", font=font, fill=0)
                draw.text((1, 15), f"CPU:  {metrics['cpu_pct']:04.1f}% (6-Core)", font=font, fill=1)
                draw.text((1, 31), f"RAM:  {metrics['ram_used_g']:.1f}G/{metrics['ram_tot_g']:.1f}G ({metrics['ram_pct']}%)", font=font, fill=1)
                draw.text((1, 47), f"NVMe: {metrics['nvme_used_g']:.0f}G/{metrics['nvme_tot_g']:.0f}G ({metrics['nvme_pct']}%)", font=font, fill=1)

            elif page == 2:
                # Screen 3: Dedicated GPU Telemetry
                draw.text((2, 0), "GPU AMPERE", font=font, fill=0)
                draw.text((104, 0), "3/6", font=font, fill=0)
                draw.text((1, 15), "Ampere: 1024-CUDA", font=font, fill=1)
                draw.text((1, 31), f"Load: {metrics['gpu_load']:.1f}% @{metrics['gpu_freq_mhz']}MHz", font=font, fill=1)
                pwr_gpu = f"{metrics['gpu_rail_w']:.2f}W" if metrics['gpu_rail_w'] > 0 else "Active"
                draw.text((1, 47), f"Temp: {metrics['gpu_c']:.1f}°C {pwr_gpu}", font=font, fill=1)

            elif page == 3:
                # Screen 4: Thermals & Power
                draw.text((2, 0), "THERM & PWR", font=font, fill=0)
                draw.text((104, 0), "4/6", font=font, fill=0)
                draw.text((1, 15), f"CPU: {metrics['cpu_c']:.1f}°C GPU:{metrics['gpu_c']:.0f}°", font=font, fill=1)
                draw.text((1, 31), f"SOC: {metrics['soc_c']:.1f}°C TJ :{metrics['tj_c']:.0f}°", font=font, fill=1)
                pwr_str = f"Pwr:  {metrics['power_w']:.2f}W (In)" if metrics["power_w"] > 0 else "Pwr:  Active (DC)"
                draw.text((1, 47), pwr_str, font=font, fill=1)

            elif page == 4:
                # Screen 5: RPi 5 & Hailo-8 NPU
                draw.text((2, 0), "RPI5 HAILO", font=font, fill=0)
                draw.text((104, 0), "5/6", font=font, fill=0)
                draw.text((1, 15), f"RPi5:  {metrics['rpi5_status']} {metrics['rpi5_temp_str']}", font=font, fill=1)
                draw.text((1, 31), f"Hailo: {metrics['hailo_status']} {metrics['hailo_temp_str']}", font=font, fill=1)
                draw.text((1, 47), f"Rate:  {metrics['hailo_rate']} ips  {metrics['hailo_lat_ms']}ms", font=font, fill=1)

            elif page == 5:
                # Screen 6: RPi 3 Nodes & SDN Switch
                draw.text((2, 0), "RPI3 NODES", font=font, fill=0)
                draw.text((104, 0), "6/6", font=font, fill=0)
                draw.text((1, 15), f"Node1: {metrics['node1_status']} {metrics['node1_temp_str']}", font=font, fill=1)
                draw.text((1, 31), f"Node2: {metrics['node2_status']} {metrics['node2_temp_str']}", font=font, fill=1)
                draw.text((1, 47), f"SDN:   {metrics['zodiac_str']}", font=font, fill=1)

            display.image(image)
            display.show()
            time.sleep(IDLE_FRAME_INTERVAL_SEC)

        except KeyboardInterrupt:
            poller.stop()
            _safe_set_invert(display, False)
            display.fill(0)
            display.show()
            break
        except Exception as err:
            print(f"Display loop iteration error: {err}")
            time.sleep(2.0)


if __name__ == "__main__":
    main()
