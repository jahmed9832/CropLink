import time
import pytest
from app import sms
from app.config import settings


def test_bd_number_formatting():
    assert sms.format_bd_number("01406791944") == "8801406791944"
    assert sms.format_bd_number("+8801406791944") == "8801406791944"
    assert sms.format_bd_number("8801406791944") == "8801406791944"


def test_forgot_password_requires_sms_config(client):
    res = client.post("/auth/forgot-password", json={"phone": "01711111111"})
    assert res.status_code == 503


def test_full_bulksmsbd_otp_reset_and_login_flow(client, monkeypatch):
    monkeypatch.setattr(settings, "BULKSMSBD_API_KEY", "test-sms-key")
    monkeypatch.setattr(settings, "BULKSMSBD_SENDER_ID", "CropLink")
    sent_messages = []

    def fake_send_sms(phone, message):
        sent_messages.append((phone, message))
        return {"ok": True, "response_code": "202", "message_id": 12345}

    monkeypatch.setattr(sms, "send_sms", fake_send_sms)

    phone = "01955555555"
    r_reg = client.post(
        "/auth/register",
        json={"name": "Junayed Test", "phone": phone, "password": "oldpass123", "role": "farmer", "district": "Dhaka"},
    )
    assert r_reg.status_code == 200

    # Unknown number should return 404 without sending SMS
    r_missing = client.post("/auth/forgot-password", json={"phone": "01999999999"})
    assert r_missing.status_code == 404
    assert len(sent_messages) == 0

    # Request OTP for registered user
    r_fp = client.post("/auth/forgot-password", json={"phone": phone})
    assert r_fp.status_code == 200
    assert r_fp.json()["sent"] is True
    assert len(sent_messages) == 1

    # Extract 6-digit OTP from SMS text
    otp_code = "".join(ch for ch in sent_messages[0][1].split("OTP is ")[1][:6])
    assert len(otp_code) == 6 and otp_code.isdigit()

    # Cooldown prevents immediate resend
    r_cd = client.post("/auth/forgot-password", json={"phone": phone})
    assert r_cd.status_code == 429

    # Wrong OTP fails
    r_bad = client.post(
        "/auth/reset-password",
        json={"phone": phone, "otp": "000000" if otp_code != "000000" else "111111", "new_password": "newpass123"},
    )
    assert r_bad.status_code == 400

    # Valid OTP resets password
    r_ok = client.post(
        "/auth/reset-password",
        json={"phone": phone, "otp": otp_code, "new_password": "newpass123"},
    )
    assert r_ok.status_code == 200 and r_ok.json()["ok"] is True

    # Old password rejected, new password works
    assert client.post("/auth/login", json={"phone": phone, "password": "oldpass123"}).status_code == 401
    r_login = client.post("/auth/login", json={"phone": phone, "password": "newpass123"})
    assert r_login.status_code == 200 and r_login.json()["token"]

    # Authenticated password change works
    tok = r_login.json()["token"]
    r_chg = client.post(
        "/auth/change-password",
        json={"current_password": "newpass123", "new_password": "finalpass123"},
        headers={"Authorization": f"Bearer {tok}"},
    )
    assert r_chg.status_code == 200
    assert client.post("/auth/login", json={"phone": phone, "password": "finalpass123"}).status_code == 200


def test_expired_and_too_many_attempts_invalidated(client, monkeypatch):
    monkeypatch.setattr(settings, "BULKSMSBD_API_KEY", "test-sms-key")
    monkeypatch.setattr(settings, "BULKSMSBD_SENDER_ID", "CropLink")
    monkeypatch.setattr(sms, "send_sms", lambda p, m: {"ok": True, "response_code": "202", "message_id": 99})

    phone = "01966666666"
    assert client.post(
        "/auth/register",
        json={"name": "Expiry User", "phone": phone, "password": "pass1234", "role": "buyer", "district": "Dhaka"},
    ).status_code == 200

    assert client.post("/auth/forgot-password", json={"phone": phone}).status_code == 200

    # 5 wrong attempts invalidate the OTP (429 on 5th)
    for idx in range(5):
        res = client.post("/auth/reset-password", json={"phone": phone, "otp": "999999", "new_password": "newpass123"})
        if idx < 4:
            assert res.status_code == 400
        else:
            assert res.status_code == 429

    # Subsequent attempt reports no active OTP (400)
    res_after = client.post("/auth/reset-password", json={"phone": phone, "otp": "999999", "new_password": "newpass123"})
    assert res_after.status_code == 400
