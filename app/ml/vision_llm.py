"""Vision-LLM grader: a large pretrained vision model looks at the photo, names the crop and judges quality.

Used first when an API key is configured (ANTHROPIC_API_KEY or GEMINI_API_KEY); on ANY failure (no key, timeout,
bad answer) the caller falls back to the local trained model. The key lives only in the server environment.
Standard library only (urllib) so no new dependency; the caller already runs grading in a worker thread."""
import base64
import hashlib
import io
import json
import re
import threading
import urllib.error
import urllib.request
from collections import OrderedDict

from ..config import settings
from ..engine.constants import CROPS

ALLOWED = list(CROPS)          # crops the rest of the app understands (batches, prices, orders)
TIMEOUT = 25
MAX_SIDE = 1024

SYSTEM = (
    "You are a produce quality inspector for Bangladeshi farmers and wholesale markets. "
    "You look at ONE photo and answer with a single JSON object and nothing else."
)

PROMPT = """Decide:
1. Does the photo mainly show ONE kind of raw agricultural produce (a vegetable, fruit, grain, root, spice or pulse)?
   If it shows cooked food, dessert, packaged goods, plants/trees without harvested produce, a mix of different items, people, animals or objects,
   set "is_produce": false and "crop": "other".
2. If it is raw produce, name it with its common English name in lower case. Prefer these exact names when they apply:
   tomato, potato, sweet potato, onion, garlic, ginger, brinjal, chili, capsicum, cabbage, cauliflower, carrot, radish, cucumber, bottle gourd,
   pumpkin, bitter gourd, okra, bean, pea, spinach, lemon, banana, mango, papaya, guava, orange, apple, watermelon, rice, wheat, lentil.
   Also give the Bangla name in "crop_bn".
3. Grade its quality:
   - "C": rotten, mouldy, badly damaged or crushed, very soft or shrivelled, sprouted or green-skinned potato, OR clearly small/undersized.
   - "B": medium size and/or minor blemishes (small spots, slight bruises, uneven size or colour).
   - "A": fresh, firm, uniform, good (medium-large or large) size, no visible defects.
   Size cannot be measured exactly from a photo; judge relative to a typical market item and use "unknown" when you cannot tell.
   Do not lower the grade for size alone when size is "unknown".

Return exactly this JSON:
{"is_produce": true|false,
  "crop": "<common english name or other>",
  "crop_bn": "<Bangla name or empty>",
  "crop_confidence": <0..1>,
  "size": "small|medium|large|unknown",
  "defects": ["rot","mould","sprouting","green_skin","cracks","pest_holes","bruises","wilting","none"],
  "grade": "A|B|C|null",
  "reason_bn": "<one short Bangla sentence>",
  "reason_en": "<one short English sentence>"}"""

ALIASES = {"eggplant": "brinjal", "aubergine": "brinjal", "chilli": "chili", "chilly": "chili", "green chili": "chili", "green chilli": "chili",
           "chili pepper": "chili", "paddy": "rice", "tomatoes": "tomato", "potatoes": "potato", "onions": "onion", "red onion": "onion"}
NOT_A_CROP = {"", "other", "none", "unknown", "mixed", "null"}

_cache = OrderedDict()
_lock = threading.Lock()
_stats = {"calls": 0, "ok": 0, "fallbacks": 0, "last_error": None}


def provider():
    if (settings.VISION_ENABLED or "true").lower() == "false":
        return None
    if settings.ANTHROPIC_API_KEY:
        return "anthropic"
    if settings.GEMINI_API_KEY:
        return "gemini"
    return None


def enabled():
    return provider() is not None


def model_name():
    return settings.VISION_MODEL or ("claude-sonnet-5-5" if provider() == "anthropic" else settings.GEMINI_MODEL)


def status():
    return {"enabled": enabled(), "provider": provider(), "model": model_name() if enabled() else None, "key_set": bool(settings.GEMINI_API_KEY or settings.ANTHROPIC_API_KEY), **_stats}


def _jpeg_b64(img):
    im = img.convert("RGB")
    im.thumbnail((MAX_SIDE, MAX_SIDE))
    b = io.BytesIO()
    im.save(b, "JPEG", quality=85)
    return base64.b64encode(b.getvalue()).decode(), b.getvalue()


def _post(url, headers, payload):
    req = urllib.request.Request(url, data=json.dumps(payload).encode(), headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
        return json.loads(r.read().decode())


def _call(b64):
    prompt = PROMPT
    if provider() == "anthropic":
        data = _post("https://api.anthropic.com/v1/messages",
                     {"x-api-key": settings.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json"},
                     {"model": model_name(), "max_tokens": 600, "system": SYSTEM,
                      "messages": [{"role": "user", "content": [
                          {"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": b64}},
                          {"type": "text", "text": prompt}]}]})
        return "".join(b.get("text", "") for b in data.get("content", []) if b.get("type") == "text")
    headers = {"x-goog-api-key": settings.GEMINI_API_KEY, "content-type": "application/json"}
    image = {"inline_data": {"mime_type": "image/jpeg", "data": b64}}
    full = {"system_instruction": {"parts": [{"text": SYSTEM}]}, "contents": [{"role": "user", "parts": [image, {"text": prompt}]}],
            "generationConfig": {"temperature": 0, "responseMimeType": "application/json"}}
    plain = {"contents": [{"parts": [image, {"text": SYSTEM + "\n\n" + prompt}]}]}          # simplest accepted shape
    last = None
    for model in dict.fromkeys([model_name(), "gemini-2.5-flash", "gemini-flash-latest"]):
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
        for payload in (full, plain):
            try:
                data = _post(url, headers, payload)
                return "".join(p.get("text", "") for p in data["candidates"][0]["content"]["parts"])
            except urllib.error.HTTPError as e:
                last = e
                if e.code not in (400, 404):          # auth, quota, server errors: retrying other shapes will not help
                    raise
    raise last


def parse(text):
    """Strict validation of the model's JSON; None if anything is off (caller then falls back)."""
    try:
        a, b = text.index("{"), text.rindex("}")
        d = json.loads(text[a:b + 1])
        crop = re.sub(r"[^a-z \-]", "", str(d.get("crop", "other")).lower()).strip()[:30]
        crop = ALIASES.get(crop, crop)
        produce = bool(d.get("is_produce")) and crop not in NOT_A_CROP
        grade = d.get("grade")
        grade = str(grade).upper().strip() if grade not in (None, "null") else None
        conf = max(0.0, min(1.0, float(d.get("crop_confidence", 0.0))))
        if produce and grade not in ("A", "B", "C"):
            return None
        defects = [str(x)[:30] for x in (d.get("defects") or [])][:6]
        size = str(d.get("size", "unknown")).lower()
        return {"is_produce": produce, "crop": crop if produce else None, "confidence": conf, "grade": grade if produce else None,
                "size": size if size in ("small", "medium", "large", "unknown") else "unknown", "defects": defects,
                "crop_bn": str(d.get("crop_bn", ""))[:30], "reason_bn": str(d.get("reason_bn", ""))[:240], "reason_en": str(d.get("reason_en", ""))[:240]}
    except Exception:
        return None


def assess(img):
    """-> normalised dict, or None when the vision model could not give a valid answer."""
    if not enabled():
        return None
    b64, raw = _jpeg_b64(img)
    key = hashlib.sha256(raw).hexdigest() + (provider() or "") + model_name()
    with _lock:
        if key in _cache:
            _cache.move_to_end(key)
            return dict(_cache[key])
    _stats["calls"] += 1
    try:
        res = parse(_call(b64))
        if res is None:
            raise ValueError("unparseable or invalid model answer")
    except Exception as e:     # network, HTTP, quota, bad JSON ... -> caller falls back to the local model
        _stats["fallbacks"] += 1
        body = ""
        if isinstance(e, urllib.error.HTTPError):
            try:
                body = e.read().decode("utf-8", "replace")[:300]
            except Exception:
                pass
        _stats["last_error"] = f"{type(e).__name__}: {str(e)[:100]} {body}".strip()
        return None
    _stats["ok"] += 1
    with _lock:
        _cache[key] = res
        while len(_cache) > 128:
            _cache.popitem(last=False)
    return dict(res)
