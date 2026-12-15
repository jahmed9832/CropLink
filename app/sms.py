"""SMS OTP delivery and verification helpers via BulkSMSBD."""
import hashlib
import hmac
import json
import secrets
import urllib.error
import urllib.parse
import urllib.request

from .config import settings

TIMEOUT = 15

_ERROR_CODES = {
    "1002": "Invalid BulkSMSBD API key.",
    "1003": "Insufficient BulkSMSBD SMS balance.",
    "1005": "Invalid or unapproved BulkSMSBD Sender ID.",
    "1032": "BulkSMSBD server IP is not whitelisted (disable IP Lock in BulkSMSBD panel).",
}


class SmsConfigError(RuntimeError):
    """Raised when BulkSMSBD credentials are missing."""


class SmsDeliveryError(RuntimeError):
    """Raised when BulkSMSBD rejects or fails to send an SMS."""


def enabled() -> bool:
    return bool(settings.BULKSMSBD_API_KEY and settings.BULKSMSBD_SENDER_ID)


def status() -> dict:
    return {
        "enabled": enabled(),
        "provider": "bulksmsbd" if enabled() else None,
        "sender_id_set": bool(settings.BULKSMSBD_SENDER_ID),
        "api_key_set": bool(settings.BULKSMSBD_API_KEY),
    }


def format_bd_number(phone: str) -> str:
    """Format normalized phone (01XXXXXXXXX or +8801XXXXXXXXX) as 8801XXXXXXXXX."""
    digits = "".join(ch for ch in str(phone or "") if ch.isdigit())
    if digits.startswith("880") and len(digits) >= 13:
        return digits
    if digits.startswith("01") and len(digits) == 11:
        return "88" + digits
    if digits.startswith("1") and len(digits) == 10:
        return "880" + digits
    return digits


def generate_otp() -> str:
    """Return a cryptographically random 6-digit numeric OTP."""
    return f"{secrets.randbelow(900000) + 100000}"


def hash_otp(phone: str, otp: str) -> str:
    """Derive a salted HMAC-SHA256 digest of phone + OTP using JWT_SECRET."""
    msg = f"otp:{phone}:{otp}".encode("utf-8")
    return hmac.new(settings.JWT_SECRET.encode("utf-8"), msg, hashlib.sha256).hexdigest()


def verify_otp_hash(phone: str, otp: str, expected_hash: str) -> bool:
    calc = hash_otp(phone, str(otp or "").strip())
    return hmac.compare_digest(calc, expected_hash or "")


def send_sms(phone: str, message: str) -> dict:
    """Send an SMS synchronously through BulkSMSBD HTTP API."""
    if not enabled():
        raise SmsConfigError("BULKSMSBD_API_KEY or BULKSMSBD_SENDER_ID is not set.")

    recipient = format_bd_number(phone)
    if len(recipient) < 11:
        raise SmsDeliveryError("Invalid recipient phone number.")

    payload = urllib.parse.urlencode(
        {
            "api_key": settings.BULKSMSBD_API_KEY,
            "type": "text",
            "number": recipient,
            "senderid": settings.BULKSMSBD_SENDER_ID,
            "message": message,
        }
    ).encode("utf-8")

    req = urllib.request.Request(
        settings.BULKSMSBD_URL,
        data=payload,
        headers={"Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json"},
        method="POST",
    )

    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        body = ""
        try:
            body = exc.read().decode("utf-8", errors="replace")[:200]
        except Exception:
            pass
        raise SmsDeliveryError(f"BulkSMSBD HTTP {exc.code}: {body or exc.reason}") from exc
    except Exception as exc:
        raise SmsDeliveryError(f"BulkSMSBD connection failed: {exc}") from exc

    try:
        data = json.loads(raw)
    except Exception as exc:
        raise SmsDeliveryError(f"Unexpected BulkSMSBD response: {raw[:160]}") from exc

    code = str(data.get("response_code", "")).strip()
    if code != "202":
        detail = _ERROR_CODES.get(code) or data.get("error_message") or data.get("success_message") or f"code {code}"
        raise SmsDeliveryError(f"BulkSMSBD rejected SMS ({code}): {detail}")

    return {"ok": True, "response_code": code, "message_id": data.get("message_id")}
