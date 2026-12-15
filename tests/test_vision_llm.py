import io
import json
import pytest
from PIL import Image
from app.config import settings
from app.ml import vision_llm
from app.ml.grader import Grader


def jpeg():
    im = Image.new("RGB", (300, 300), (200, 160, 90)); b = io.BytesIO(); im.save(b, "JPEG"); return b.getvalue()


def answer(**kw):
    d = {"is_produce": True, "crop": "potato", "crop_confidence": 0.93, "size": "medium", "defects": ["none"], "grade": "B",
         "reason_bn": "মাঝারি আকার", "reason_en": "Medium size, clean skin."}
    d.update(kw)
    return json.dumps(d)


@pytest.fixture()
def vision(monkeypatch):
    monkeypatch.setattr(settings, "ANTHROPIC_API_KEY", "test-key")
    vision_llm._cache.clear()
    box = {"text": answer()}
    monkeypatch.setattr(vision_llm, "_call", lambda b64: box["text"])
    return box


def test_disabled_without_key(monkeypatch):
    monkeypatch.setattr(settings, "ANTHROPIC_API_KEY", ""); monkeypatch.setattr(settings, "GEMINI_API_KEY", "")
    assert not vision_llm.enabled() and vision_llm.assess(Image.new("RGB", (50, 50))) is None


def test_auto_detects_crop_and_grades(vision):
    r = Grader().grade_bytes(jpeg(), "auto")
    assert r["crop"] == "potato" and r["grade"] == "B" and r["crop_status"] == "ok"
    assert r["model_data_source"] == "vision_llm:anthropic" and r["explanation"] and r["size"] == "medium"
    assert abs(sum(r["probabilities"].values()) - 1) < 0.01


def test_works_for_crops_the_local_model_does_not_know(vision):
    vision["text"] = answer(crop="onion", grade="A")
    r = Grader().grade_bytes(jpeg(), "auto")
    assert r["crop"] == "onion" and r["grade"] == "A"


def test_not_produce_gives_message_and_no_grade(vision):
    vision["text"] = answer(is_produce=False, crop="other", grade=None)
    r = Grader().grade_bytes(jpeg(), "auto")
    assert r["grade"] is None and r["crop_status"] == "unknown_object" and r["image_issues"]


def test_selected_crop_mismatch_gives_no_grade(vision):
    r = Grader().grade_bytes(jpeg(), "tomato")
    assert r["grade"] is None and r["crop_status"] == "crop_mismatch" and r["detected_crop"] == "potato"


def test_bad_answer_or_outage_falls_back_to_local_model(vision, monkeypatch):
    vision["text"] = "sorry I cannot help"
    r = Grader().grade_bytes(jpeg(), "auto")
    assert not str(r["model_data_source"]).startswith("vision_llm")
    def boom(b64): raise OSError("network down")
    vision_llm._cache.clear(); monkeypatch.setattr(vision_llm, "_call", boom)
    r = Grader().grade_bytes(jpeg(), "auto")
    assert not str(r["model_data_source"]).startswith("vision_llm") and vision_llm.status()["last_error"]


def test_parse_accepts_code_fences_and_rejects_invalid_grade():
    assert vision_llm.parse("```json\n" + answer() + "\n```")["grade"] == "B"
    assert vision_llm.parse(answer(grade="Z")) is None
    assert vision_llm.parse(answer(crop="banana"))["crop"] == "banana"
    assert vision_llm.parse(answer(crop="Eggplant"))["crop"] == "brinjal"
    assert vision_llm.parse(answer(crop="other"))["is_produce"] is False


def test_health_reports_vision_status(client):
    j = client.get("/health").json()
    assert "vision_grader" in j and j["vision_grader"]["enabled"] in (True, False)


def test_any_crop_is_graded_but_passport_only_for_app_crops(vision):
    vision["text"] = answer(crop="banana", crop_bn="কলা", grade="A")
    r = Grader().grade_bytes(jpeg(), "auto")
    assert r["crop"] == "banana" and r["grade"] == "A" and r["passport_supported"] is False and r["crop_label"]
    vision_llm._cache.clear(); vision["text"] = answer(crop="potato")
    assert Grader().grade_bytes(jpeg(), "auto")["passport_supported"] is True


def test_api_flow_banana_graded_without_passport_potato_with_passport(client, vision):
    client.post("/auth/register", json={"name": "T", "phone": "01933333333", "password": "pass12345", "role": "farmer", "location": "Gazipur"})
    tok = client.post("/auth/login", json={"phone": "01933333333", "password": "pass12345"}).json()["token"]
    h = {"Authorization": "Bearer " + tok}
    f = lambda: {"file": ("a.jpg", jpeg(), "image/jpeg")}
    vision["text"] = answer(crop="banana", grade="A")
    r = client.post("/grade", files=f(), headers=h)
    assert r.status_code == 200 and r.json()["crop"] == "banana" and r.json()["grade"] == "A"
    r = client.post("/batches/from-photo", files=f(), data={"quantity_kg": "100", "district": "Gazipur"}, headers=h)
    assert r.status_code == 422                                  # no market data for banana -> no passport
    vision_llm._cache.clear(); vision["text"] = answer(crop="potato", grade="A")
    r = client.post("/batches/from-photo", files=f(), data={"quantity_kg": "100", "district": "Gazipur"}, headers=h)
    assert r.status_code == 200 and r.json()["batch"]["crop"] == "potato"


def test_gemini_retries_simpler_payload_and_other_model(monkeypatch):
    import urllib.error
    monkeypatch.setattr(settings, "ANTHROPIC_API_KEY", ""); monkeypatch.setattr(settings, "GEMINI_API_KEY", "g-key")
    calls = []
    def fake_post(url, headers, payload):
        calls.append((url.split("/models/")[1].split(":")[0], "system_instruction" in payload))
        if len(calls) < 3:
            raise urllib.error.HTTPError(url, 400 if len(calls) == 1 else 404, "bad", {}, io.BytesIO(b'{"error":"x"}'))
        return {"candidates": [{"content": {"parts": [{"text": answer()}]}}]}
    monkeypatch.setattr(vision_llm, "_post", fake_post)
    assert vision_llm.parse(vision_llm._call("AAAA"))["crop"] == "potato"
    assert calls[0][1] is True and calls[1][1] is False and calls[2][0] != calls[0][0]


def test_http_error_body_is_kept_in_status(monkeypatch):
    import urllib.error
    monkeypatch.setattr(settings, "GEMINI_API_KEY", "g-key"); monkeypatch.setattr(settings, "ANTHROPIC_API_KEY", "")
    vision_llm._cache.clear()
    def boom(b64): raise urllib.error.HTTPError("u", 403, "Forbidden", {}, io.BytesIO(b'{"error":"API key not valid"}'))
    monkeypatch.setattr(vision_llm, "_call", boom)
    assert vision_llm.assess(Image.new("RGB", (60, 60), (10, 200, 10))) is None
    assert "API key not valid" in vision_llm.status()["last_error"]
