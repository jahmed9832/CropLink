import pytest

from app.config import settings
from app.engine.constants import CROPS, NATIONAL_MARKET, REAL_DATA_CROPS
from app.ml.forecaster import MIN_HISTORY, Forecaster
from app.ml.preprocess import GEOGRAPHIC_SCOPE, run_preprocessing


def test_preprocessing_cleaning_decisions_and_usable_rows():
    df, report = run_preprocessing()
    assert report["data_source"] == "AgriPriceBD"
    assert report["market_identifier"] == NATIONAL_MARKET
    assert report["total_usable_rows"] == 8895
    assert sorted(report["crops"]) == sorted(REAL_DATA_CROPS)
    assert (df["market"] == NATIONAL_MARKET).all()
    assert (df["wholesale_price"] > 0).all()

    chili_log = next(f for f in report["files"] if f["standardized_crop"] == "chili")
    assert chili_log["pcs_reclassified_to_kg_by_price_continuity"] == 1
    assert chili_log["retail_nonpositive_set_nan"] == 4
    assert chili_log["wholesale_min_max_swapped"] == 13
    assert chili_log["retail_min_max_swapped"] == 8
    assert chili_log["wholesale_max_extreme_typos_cleared"] == 3
    assert chili_log["iqr_seasonal_spikes_preserved"] > 0


def test_real_forecaster_model_loading_and_multi_crop_predictions():
    fc_model = Forecaster()
    assert fc_model.metrics["data_source"] == "AgriPriceBD"
    assert fc_model.metrics["geographic_scope"] == GEOGRAPHIC_SCOPE
    assert "7" in fc_model.metrics["horizons"]
    assert "14" in fc_model.metrics["horizons"]

    for crop in REAL_DATA_CROPS:
        series = fc_model.real_series(crop, NATIONAL_MARKET)
        assert series is not None and len(series) >= MIN_HISTORY
        out = fc_model.forecast(crop, NATIONAL_MARKET, series)
        assert out["current_price"] > 0
        assert out["h7"]["low"] <= out["h7"]["base"] <= out["h7"]["high"]
        assert out["h14"]["low"] <= out["h14"]["base"] <= out["h14"]["high"]
        assert out["trend"] in ("up", "down", "flat")
        assert out["data_source"] == "AgriPriceBD"
        assert out["geographic_scope"] == GEOGRAPHIC_SCOPE


def test_forecaster_rejects_short_history():
    fc_model = Forecaster()
    short_series = [["2025-05-01", 50.0], ["2025-05-02", 52.0]]
    with pytest.raises(ValueError):
        fc_model.forecast("chili", NATIONAL_MARKET, short_series)


def test_no_silent_synthetic_fallback_for_legacy_crops_and_city_markets(client, farmer_headers):
    old_flag = settings.ALLOW_SYNTHETIC_DATA
    try:
        settings.ALLOW_SYNTHETIC_DATA = False

        # Legacy crop without real data must return 503 no_real_price_data
        r_legacy = client.get("/forecast?crop=potato&market=National", headers=farmer_headers)
        assert r_legacy.status_code == 503
        assert r_legacy.json()["code"] == "no_real_price_data"

        # Real crop queried at city-level market without DB data must NOT fabricate Dhaka prices
        r_city = client.get("/forecast?crop=chili&market=Dhaka", headers=farmer_headers)
        assert r_city.status_code == 503
        assert r_city.json()["code"] == "no_real_price_data"

        # Real crop at National market MUST succeed using real AgriPriceBD data even with flag OFF
        for crop in REAL_DATA_CROPS:
            r_real = client.get(f"/forecast?crop={crop}&market=National", headers=farmer_headers)
            assert r_real.status_code == 200
            data = r_real.json()
            assert data["is_synthetic"] is False
            assert data["data_source"] == "AgriPriceBD"
            assert data["geographic_scope"] == GEOGRAPHIC_SCOPE
            assert data["h7"]["low"] <= data["h7"]["base"] <= data["h7"]["high"]
            assert data["h14"]["low"] <= data["h14"]["base"] <= data["h14"]["high"]

        # /prices/today?market=National returns the 5 real crops and marks legacy crops unavailable
        r_today = client.get("/prices/today?market=National", headers=farmer_headers)
        assert r_today.status_code == 200
        today_data = r_today.json()
        assert {p["crop"] for p in today_data["prices"]} == set(REAL_DATA_CROPS)
        assert "tomato" in today_data["unavailable_crops"]
    finally:
        settings.ALLOW_SYNTHETIC_DATA = old_flag


def test_real_decision_engine_and_bilingual_support(client, farmer_headers):
    old_flag = settings.ALLOW_SYNTHETIC_DATA
    try:
        settings.ALLOW_SYNTHETIC_DATA = False
        # English decision on real garlic data
        r_en = client.post(
            "/decision/net-profit",
            json={"crop": "garlic", "quantity_kg": 300, "grade": "A", "market": "National"},
            headers={**farmer_headers, "Accept-Language": "en"},
        )
        assert r_en.status_code == 200
        d_en = r_en.json()
        assert d_en["is_synthetic"] is False
        assert d_en["data_source"] == "AgriPriceBD"
        assert d_en["recommended"]
        assert len(d_en["options"]) >= 3

        # Bangla decision on real chickpea data
        r_bn = client.post(
            "/decision/net-profit",
            json={"crop": "chickpea", "quantity_kg": 400, "grade": "B", "market": "National"},
            headers={**farmer_headers, "Accept-Language": "bn"},
        )
        assert r_bn.status_code == 200
        d_bn = r_bn.json()
        assert d_bn["is_synthetic"] is False
        assert any("\u0980" <= ch <= "\u09ff" for ch in d_bn["explanation"][0])

        # /meta includes all real + legacy crops and National market with BN/EN names
        meta = client.get("/meta").json()
        for c in CROPS:
            assert c in meta["crops"]
            assert c in meta["names"]["crops"]
        assert NATIONAL_MARKET in meta["markets"]
        assert NATIONAL_MARKET in meta["names"]["markets"]
    finally:
        settings.ALLOW_SYNTHETIC_DATA = old_flag
