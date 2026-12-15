from app.config import settings


def test_hardware_ingest_calibration_crop_and_commands(client, farmer_headers):
    dev_id = "CC-TEST01"
    headers = {"X-Device-Key": "croplink_V1.0", "X-Device-Id": dev_id}

    # 1. ESP32 sends initial calibrated telemetry for VEG
    payload = {
        "type": "status",
        "event": "calibrated",
        "id": dev_id,
        "name": "CropLink-Sensor-01",
        "fw": "4.3.4",
        "profile": {"idx": 0, "code": "VEG", "name": "VEGETABLE"},
        "sensors": {"temp_c": 26.5, "hum_pct": 74.0, "nh3_ppm": 4.2, "ratio": 0.94, "rs_base": 118.4, "gas_confidence": 0.95},
        "shelf": {"remaining_h": 31.2, "remaining_txt": "1d 7h", "speed_x": 1.54},
        "alert": {"level": 0, "text": "SAFE: OPTIMAL STATE", "reasons": [], "episode": None, "notify": False},
        "control": {"last_src": "MANUAL", "calibrating": False, "buzzer_en": True},
    }
    r_ing = client.post("/api/v1/ingest", json=payload, headers=headers)
    assert r_ing.status_code == 200
    assert r_ing.json()["ok"] is True
    assert r_ing.json()["commands"] == []

    # 2. App fetches device list & report
    r_list = client.get("/hardware/devices", headers=farmer_headers)
    assert r_list.status_code == 200
    assert any(d["device_id"] == dev_id for d in r_list.json()["devices"])

    r_rep = client.get(f"/hardware/devices/{dev_id}/report", headers=farmer_headers)
    assert r_rep.status_code == 200
    rep = r_rep.json()
    assert rep["online"] is True
    assert rep["calibrated"] is True
    assert rep["selected_crop"] == "VEG"
    assert rep["shelf_life"]["remaining_h"] == 31.2

    # 3. App switches crop to MILK (idx=2) -> command queued & shelf-life updates immediately
    r_cmd = client.post(
        f"/hardware/devices/{dev_id}/command",
        json={"cmd": "set_profile", "crop": "MILK"},
        headers=farmer_headers,
    )
    assert r_cmd.status_code == 200
    assert r_cmd.json()["queued"] is True
    assert r_cmd.json()["report"]["selected_crop"] == "MILK"
    assert r_cmd.json()["report"]["shelf_life"]["remaining_h"] < 5.0

    # 4. Next ESP32 ingest receives queued command & ACKs it
    r_ing2 = client.post("/api/v1/ingest", json={**payload, "event": "tick"}, headers=headers)
    assert r_ing2.status_code == 200
    cmds = r_ing2.json()["commands"]
    assert len(cmds) == 1 and cmds[0]["cmd"] == "set_profile" and cmds[0]["idx"] == 2

    cid = cmds[0]["cmd_id"]
    r_ack = client.post(f"/api/v1/devices/{dev_id}/commands/{cid}/ack", json={"ok": True}, headers=headers)
    assert r_ack.status_code == 200 and r_ack.json()["ok"] is True

    # 5. Sudden change alert is surfaced for app notification
    alert_payload = {
        **payload,
        "event": "alert_escalate",
        "alert": {"level": 1, "text": "GAS SPIKE", "reasons": ["GAS_JUMP"], "episode": "ep-99", "notify": True},
    }
    assert client.post("/api/v1/ingest", json=alert_payload, headers=headers).status_code == 200
    r_rep2 = client.get(f"/hardware/devices/{dev_id}/report", headers=farmer_headers)
    assert r_rep2.json()["alert"]["sudden_change"] is True
    assert r_rep2.json()["alert"]["episode"] == "ep-99"
    assert r_rep2.json()["alert"]["notify"] is True


def test_hardware_rejects_bad_device_key(client):
    r = client.post("/api/v1/ingest", json={"id": "CC-BAD"}, headers={"X-Device-Key": "wrong-key"})
    assert r.status_code == 401


def test_hardware_websocket_realtime_device_and_app(client, farmer_auth):
    dev_id = "CC-WS01"
    tok = farmer_auth["Authorization"].replace("Bearer ", "")

    with client.websocket_connect(f"/ws/device?id={dev_id}&key=croplink_V1.0") as ws_dev:
        with client.websocket_connect(f"/ws/app?token={tok}&device_id={dev_id}") as ws_app:
            snap = ws_app.receive_json()
            assert snap["type"] == "snapshot"

            # Device sends calibrated telemetry -> app receives real-time report
            ws_dev.send_json({
                "type": "status",
                "event": "calibrated",
                "id": dev_id,
                "profile": {"idx": 1, "code": "FRUIT", "name": "FRUITS"},
                "sensors": {"temp_c": 24.0, "hum_pct": 70.0, "nh3_ppm": 3.1, "rs_base": 120.0},
                "shelf": {"remaining_h": 68.0, "remaining_txt": "2d 20h", "speed_x": 1.4},
                "alert": {"level": 0, "text": "SAFE: OPTIMAL STATE", "reasons": []},
            })
            msg = ws_app.receive_json()
            assert msg["type"] == "report"
            assert msg["report"]["device_id"] == dev_id
            assert msg["report"]["calibrated"] is True
            assert msg["report"]["selected_crop"] == "FRUIT"

            # App sends calibrate command -> device receives immediately over WebSocket
            r_cmd = client.post(
                f"/hardware/devices/{dev_id}/command",
                json={"cmd": "calibrate"},
                headers=farmer_auth["headers"],
            )
            assert r_cmd.status_code == 200
            cmd_ws = ws_dev.receive_json()
            assert cmd_ws["type"] == "command" and cmd_ws["cmd"] == "calibrate"
