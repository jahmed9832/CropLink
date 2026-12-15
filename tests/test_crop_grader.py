import glob
import io
import os
import pytest
from PIL import Image, ImageDraw
from app.config import settings
from app.ml.grader import Grader

pytestmark = pytest.mark.skipif(not os.path.exists(os.path.join(settings.MODELS_DIR, "crop_grader.joblib")), reason="crop grader not trained")


def jpeg(color, bg=(255, 255, 255)):
    im = Image.new("RGB", (300, 300), bg)
    ImageDraw.Draw(im).ellipse([60, 60, 240, 240], fill=color)
    b = io.BytesIO(); im.save(b, "JPEG"); return b.getvalue()


def photos(crop, grade="A", n=15):
    return [open(f, "rb").read() for f in sorted(glob.glob(f"data/images/{crop}/{grade}/*.jpg"))[:n]]


def test_loaded_and_unsupported_crop_uses_generic_model():
    g = Grader()
    assert g.crop_grader is not None
    assert g.grade_bytes(jpeg((220, 220, 220)), "onion")["model_data_source"] != "web_photos_small"


def test_blank_or_non_vegetable_photo_gets_message_and_no_grade():
    g = Grader()
    for crop in ("tomato", "potato", "brinjal"):
        r = g.grade_bytes(jpeg((120, 120, 120), bg=(120, 120, 120)), crop)
        assert r["grade"] is None and r["crop_status"] == "unknown_object" and r["image_issues"] and r["needs_manual_review"]


def test_correct_crop_photos_get_a_grade():
    g = Grader()
    for crop in ("tomato", "potato", "brinjal"):
        data = photos(crop)
        if not data:
            pytest.skip("training photos not present")
        res = [g.grade_bytes(d, crop) for d in data]
        assert sum(r["grade"] in ("A", "B", "C") for r in res) >= 0.8 * len(res)
        assert all(r["model_data_source"] == "web_photos_small" for r in res)


def test_wrong_selected_crop_gives_message_no_grade():
    g = Grader()
    data = photos("brinjal")
    if not data:
        pytest.skip("training photos not present")
    res = [g.grade_bytes(d, "tomato") for d in data]
    assert sum(r["grade"] is None and bool(r["image_issues"]) for r in res) >= 0.7 * len(res)


def test_health_reports_crop_grader(client):
    j = client.get("/health").json()
    assert j["crop_grader"]["loaded"] is True and j["crop_grader"]["error"] is None


def test_auto_detect_crop_and_grade():
    g = Grader()
    for crop in ("tomato", "potato", "brinjal"):
        data = photos(crop, n=20)
        if not data:
            pytest.skip("training photos not present")
        res = [g.grade_bytes(d, "auto") for d in data]
        assert sum(r["crop"] == crop and r["grade"] in ("A", "B", "C") for r in res) >= 0.8 * len(res)
        assert all(r["selected_crop"] is None for r in res)


def test_auto_unknown_photo_gives_message_no_grade():
    r = Grader().grade_bytes(jpeg((120, 120, 120), bg=(120, 120, 120)), "auto")
    assert r["grade"] is None and r["crop"] is None and r["crop_status"] == "unknown_object" and r["image_issues"]


def test_health_and_root_report_graders(client):
    assert client.get("/").json()["status"] == "running"
    h = client.get("/health").json()
    assert h["crop_grader"]["loaded"] is True
    assert "vision_grader" in h
