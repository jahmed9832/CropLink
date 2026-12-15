"""Structured Evaluation & Guardrail Summary for CropLink /evals/summary and /docs."""
from __future__ import annotations

from .engine.rag import KNOWLEDGE_CHUNKS


def get_eval_summary(
    forecaster_metrics: dict | None = None,
    grader_metrics: dict | None = None,
    crop_grader_metrics: dict | None = None,
) -> dict:
    """Return verified model, RAG, and security/AI guardrail evaluation metadata."""
    fc = forecaster_metrics or {}
    h7 = (fc.get("horizons") or {}).get("7") or {}
    h14 = (fc.get("horizons") or {}).get("14") or {}
    gr = grader_metrics or {}
    cg = crop_grader_metrics or {}

    return {
        "forecasting": {
            "dataset": fc.get("data_source", "AgriPriceBD"),
            "split_protocol": fc.get("split_protocol", "chronological_70_15_15_with_embargo_gap"),
            "crops": fc.get("crops_trained", []),
            "horizon_7d": {
                "model": h7.get("selected_model", "ridge"),
                "mae_bdt": h7.get("mae_bdt"),
                "rmse_bdt": h7.get("rmse_bdt"),
                "mape_pct": h7.get("mape_pct"),
                "n_test": h7.get("n_test"),
            },
            "horizon_14d": {
                "model": h14.get("selected_model", "ridge"),
                "mae_bdt": h14.get("mae_bdt"),
                "rmse_bdt": h14.get("rmse_bdt"),
                "mape_pct": h14.get("mape_pct"),
                "n_test": h14.get("n_test"),
            },
        },
        "photo_grading": {
            "vision_llm": "gemini-2.5-flash (strict JSON schema + SHA-256 response cache)",
            "local_crop_grader": {
                "loaded": bool(cg),
                "crops": cg.get("crops", ["tomato", "potato", "brinjal"]),
                "data_source": cg.get("data_source", "web_photos_small"),
                "non_produce_rejection": True,
            },
            "synthetic_baseline": {
                "accuracy": gr.get("accuracy"),
                "macro_f1": gr.get("macro_f1"),
                "n_test": gr.get("n_test"),
            },
        },
        "hybrid_rag": {
            "retriever": "BM25-TFIDF + Bilingual Keyword Tag Boost",
            "corpus_chunks": len(KNOWLEDGE_CHUNKS),
            "languages": ["bn", "banglish", "en"],
            "grounded_citations": True,
        },
        "guardrails": [
            {"name": "Prompt Injection & Jailbreak Filter", "status": "active", "location": "app/engine/rag.py"},
            {"name": "Deterministic Math Bypass (No LLM Hallucination on Prices/Profit)", "status": "active", "location": "app/main.py"},
            {"name": "Non-Produce & Crop-Mismatch Rejection", "status": "active", "location": "app/ml/crop_grader.py"},
            {"name": "No Silent Synthetic Price Fallback (NoRealPriceDataException)", "status": "active", "location": "app/ml/forecaster.py"},
            {"name": "Decompression Bomb Guard (Image.MAX_IMAGE_PIXELS)", "status": "active", "location": "app/main.py"},
            {"name": "JWT HS256 Algorithm Enforcement + PBKDF2-SHA256 (200k)", "status": "active", "location": "app/auth.py"},
            {"name": "Auth Rate Limiter + OTP 60s Cooldown & 5-Attempt Lockout", "status": "active", "location": "app/main.py"},
        ],
    }
