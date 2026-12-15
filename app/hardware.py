"""Hardware ESP32 Cold-Chain Sensor integration (4 presets: VEG, FRUIT, MILK, GRAIN)."""
import asyncio
import hmac
import json
import math
from typing import Any, Dict, Optional

from fastapi import WebSocket

from .config import settings

ACCEPTED_DEFAULT_KEYS = ("croplink_V1.0", "agriguard_V1.0")

HARDWARE_PRESETS = [
    {
        "idx": 0,
        "code": "VEG",
        "name_en": "Vegetables",
        "name_bn": "শাকসবজি",
        "temp_min": 1.0,
        "temp_max": 28.0,
        "hum_max": 90.0,
        "shelf_ref_h": 48.0,
        "q10": 2.5,
    },
    {
        "idx": 1,
        "code": "FRUIT",
        "name_en": "Fruits",
        "name_bn": "ফলমূল",
        "temp_min": 8.0,
        "temp_max": 26.0,
        "hum_max": 82.0,
        "shelf_ref_h": 96.0,
        "q10": 2.3,
    },
    {
        "idx": 2,
        "code": "MILK",
        "name_en": "Milk / Liquid",
        "name_bn": "দুধ ও তরল",
        "temp_min": 1.0,
        "temp_max": 10.0,
        "hum_max": 80.0,
        "shelf_ref_h": 5.0,
        "q10": 3.0,
    },
    {
        "idx": 3,
        "code": "GRAIN",
        "name_en": "Grains / Pulses",
        "name_bn": "শস্য ও ডাল",
        "temp_min": 5.0,
        "temp_max": 30.0,
        "hum_max": 65.0,
        "shelf_ref_h": 720.0,
        "q10": 1.8,
    },
]

_BY_CODE = {p["code"]: p for p in HARDWARE_PRESETS}
_BY_IDX = {p["idx"]: p for p in HARDWARE_PRESETS}


def verify_device_key(key: Optional[str]) -> bool:
    if not key:
        return False
    k = str(key).strip()
    allowed = list(ACCEPTED_DEFAULT_KEYS)
    if settings.DEVICE_API_KEY:
        allowed.append(settings.DEVICE_API_KEY)
    return any(hmac.compare_digest(k, candidate) for candidate in allowed)


def resolve_preset(crop_or_idx: Any = 0) -> Dict[str, Any]:
    if isinstance(crop_or_idx, int) or (isinstance(crop_or_idx, str) and crop_or_idx.isdigit()):
        return _BY_IDX.get(int(crop_or_idx), HARDWARE_PRESETS[0])
    code = str(crop_or_idx or "VEG").strip().upper()
    return _BY_CODE.get(code, HARDWARE_PRESETS[0])


def format_duration_bn(hours: float) -> str:
    if hours <= 0:
        return "০ ঘণ্টা (ঝুঁকিপূর্ণ)"
    if hours >= 48:
        days = int(hours // 24)
        rem_h = int(round(hours % 24))
        return f"{days} দিন {rem_h} ঘণ্টা" if rem_h else f"{days} দিন"
    h = int(hours)
    m = int(round((hours - h) * 60))
    return f"{h} ঘণ্টা {m} মি." if m and h < 10 else f"{round(hours, 1)} ঘণ্টা"


def format_duration_en(hours: float) -> str:
    if hours <= 0:
        return "0h (Critical)"
    if hours >= 48:
        days = int(hours // 24)
        rem_h = int(round(hours % 24))
        return f"{days}d {rem_h}h" if rem_h else f"{days}d"
    h = int(hours)
    m = int(round((hours - h) * 60))
    return f"{h}h {m}m" if m and h < 10 else f"{round(hours, 1)}h"


def estimate_shelf_life(
    preset: Dict[str, Any],
    temp_c: Optional[float],
    hum_pct: Optional[float] = None,
    device_shelf: Optional[Dict[str, Any]] = None,
    use_device_shelf: bool = True,
) -> Dict[str, Any]:
    """Compute remaining fresh hours at the current sensor temperature using Q10 model."""
    t = 25.0 if temp_c is None or not math.isfinite(float(temp_c)) else float(temp_c)
    hum = None if hum_pct is None or not math.isfinite(float(hum_pct)) else float(hum_pct)

    # Use firmware's own live shelf-life when viewing the device's currently selected crop
    if use_device_shelf and isinstance(device_shelf, dict) and device_shelf.get("remaining_h") is not None:
        rem_h = max(0.0, float(device_shelf["remaining_h"]))
        speed = float(device_shelf.get("speed_x") or 1.0)
    else:
        q10 = float(preset["q10"])
        ref_h = float(preset["shelf_ref_h"])
        speed = q10 ** ((t - 20.0) / 10.0)
        if hum is not None and hum > float(preset["hum_max"]):
            speed *= 1.0 + min(1.0, (hum - float(preset["hum_max"])) * 0.03)
        rem_h = round(max(0.0, ref_h / max(0.25, speed)), 1)

    status = "fresh"
    if t > preset["temp_max"] or rem_h <= 6.0:
        status = "critical"
    elif t > preset["temp_max"] - 3.0 or (hum is not None and hum > preset["hum_max"]) or rem_h <= 18.0:
        status = "warning"

    if status == "critical":
        advice_bn = f"তাপমাত্রা {t:.1f}°C ({preset['name_bn']}-এর জন্য বেশি)। দ্রুত ঠান্ডা স্থানে নিন বা বিক্রি করুন।"
        advice_en = f"Temp {t:.1f}°C is risky for {preset['name_en']}. Cool immediately or sell now."
    elif status == "warning":
        advice_bn = f"তাপমাত্রা {t:.1f}°C — সতর্ক থাকুন, শীঘ্রই বিক্রির পরিকল্পনা করুন।"
        advice_en = f"Temp {t:.1f}°C — monitor closely and plan to sell soon."
    else:
        advice_bn = f"তাপমাত্রা {t:.1f}°C — {preset['name_bn']} সংরক্ষণের জন্য নিরাপদ অবস্থায় আছে।"
        advice_en = f"Temp {t:.1f}°C — {preset['name_en']} is in safe storage condition."

    return {
        "crop_code": preset["code"],
        "crop_idx": preset["idx"],
        "crop_name_bn": preset["name_bn"],
        "crop_name_en": preset["name_en"],
        "remaining_h": round(rem_h, 1),
        "remaining_txt_en": format_duration_en(rem_h),
        "remaining_txt_bn": format_duration_bn(rem_h),
        "speed_x": round(speed, 2),
        "status": status,
        "temp_min": preset["temp_min"],
        "temp_max": preset["temp_max"],
        "hum_max": preset["hum_max"],
        "advice_bn": advice_bn,
        "advice_en": advice_en,
    }


class WsHub:
    """In-memory WebSocket hub bridging ESP32 devices (/ws/device) and mobile clients (/ws/app)."""

    def __init__(self) -> None:
        self.device_sockets: Dict[str, WebSocket] = {}
        self.app_sockets: Dict[WebSocket, Optional[str]] = {}
        self._lock = asyncio.Lock()

    async def register_device(self, device_id: str, ws: WebSocket) -> None:
        async with self._lock:
            self.device_sockets[device_id] = ws

    async def unregister_device(self, device_id: str, ws: Optional[WebSocket] = None) -> None:
        async with self._lock:
            if ws is None or self.device_sockets.get(device_id) is ws:
                self.device_sockets.pop(device_id, None)

    async def register_app(self, ws: WebSocket, device_id: Optional[str] = None) -> None:
        async with self._lock:
            self.app_sockets[ws] = device_id

    async def unregister_app(self, ws: WebSocket) -> None:
        async with self._lock:
            self.app_sockets.pop(ws, None)

    def has_app_clients(self) -> bool:
        return len(self.app_sockets) > 0

    async def send_to_device(self, device_id: str, payload: dict) -> bool:
        ws = self.device_sockets.get(device_id)
        if not ws:
            return False
        try:
            await ws.send_text(json.dumps(payload))
            return True
        except Exception:
            await self.unregister_device(device_id, ws)
            return False

    async def broadcast_app(self, device_id: str, payload: dict) -> None:
        if not self.app_sockets:
            return
        msg = json.dumps(payload)
        dead = []
        for ws, filter_id in list(self.app_sockets.items()):
            if filter_id and filter_id != device_id:
                continue
            try:
                await ws.send_text(msg)
            except Exception:
                dead.append(ws)
        for ws in dead:
            await self.unregister_app(ws)


ws_hub = WsHub()
