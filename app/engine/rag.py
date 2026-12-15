"""Lightweight Hybrid RAG (BM25/TF-IDF + Bilingual Keyword Boost) and Prompt Guardrails."""
from __future__ import annotations

import math
import re
from collections import Counter

# Curated Bangladesh Agricultural, Cold-Chain & Fair-Market Knowledge Chunks
KNOWLEDGE_CHUNKS = [
    {
        "id": "kb_q10_cold_chain",
        "title": "ESP32 Q10 Cold-Chain & Ammonia (NH3) Spoilage Model",
        "category": "cold_chain",
        "tags": ["esp32", "q10", "sensor", "nh3", "gas", "mq135", "dht11", "cold", "storage", "calibrate", "সংরক্ষণ", "গ্যাস", "তাপমাত্রা", "ডিভাইস"],
        "snippet": (
            "CropLink's ESP32 cold-chain node uses DHT11 (temperature/humidity) and MQ135 (NH3 gas ratio). "
            "Remaining shelf life is estimated with a Q10=2.0 biological decay rate adjusted for high-humidity stress (>85% RH). "
            "Sudden NH3 or temperature spikes trigger real-time WebSocket alerts (<1s) to the CropLink app."
        ),
    },
    {
        "id": "kb_veg_storage",
        "title": "Fresh Vegetable Cold Storage (VEG Preset)",
        "category": "cold_chain",
        "tags": ["veg", "vegetable", "tomato", "brinjal", "cucumber", "chili", "সবজি", "টমেটো", "বেগুন", "শসা", "মরিচ", "tometo", "begun"],
        "snippet": (
            "Leafy and fresh vegetables (VEG preset) maintain optimal freshness near 4°C baseline (48h reference shelf life at baseline). "
            "Every 10°C rise roughly halves shelf life (Q10=2.0). Maintain 80–90% humidity without condensation to prevent fungal rot."
        ),
    },
    {
        "id": "kb_fruit_storage",
        "title": "Fruit Storage & Ethylene/Gas Spoilage Control (FRUIT Preset)",
        "category": "cold_chain",
        "tags": ["fruit", "mango", "banana", "ফল", "আম", "কলা", "ripening", "gas"],
        "snippet": (
            "Fruits (FRUIT preset) use an 8°C baseline (72h reference shelf life). Rising MQ135 NH3/VOC gas levels indicate accelerated ripening or bruising decay; "
            "separate bruised units immediately and increase airflow."
        ),
    },
    {
        "id": "kb_grain_storage",
        "title": "Grain & Dry Crop Storage (GRAIN Preset)",
        "category": "cold_chain",
        "tags": ["grain", "rice", "chickpea", "dhan", "chola", "ধান", "চাল", "ছোলা", "শস্য", "moisture", "mold"],
        "snippet": (
            "Dry grains and pulses (GRAIN preset: 20°C baseline, 720h reference) require low relative humidity (<65% RH) to prevent aflatoxin and mold. "
            "If humidity exceeds 75%, ventilate or dry before sealing sacks."
        ),
    },
    {
        "id": "kb_dairy_milk",
        "title": "Raw Milk Cold-Chain Thresholds (MILK Preset)",
        "category": "cold_chain",
        "tags": ["milk", "dairy", "দুধ", "দুগ্ধ", "spoiled"],
        "snippet": (
            "Raw milk (MILK preset: 4°C baseline, 24h reference) spoils rapidly above 10°C. "
            "Keep cooling active and dispatch to collection centers before remaining freshness drops below 25%."
        ),
    },
    {
        "id": "kb_tomato_grading",
        "title": "Tomato Post-Harvest Quality & Grading Guidelines",
        "category": "grading",
        "tags": ["tomato", "টমেটো", "tometo", "grade", "গ্রেড", "পচন", "দাগ", "bruise", "color"],
        "snippet": (
            "Grade A tomatoes have uniform red/pink ripeness, firm skin, zero cracks, and clean stems. "
            "Grade B allows minor surface blemishes (<10%) with firm flesh. Grade C shows soft spots or bruising and should be sold locally immediately."
        ),
    },
    {
        "id": "kb_potato_grading",
        "title": "Potato Curing, Sprouting & Greening Prevention",
        "category": "grading",
        "tags": ["potato", "আলু", "alu", "sprout", "green", "গজানো", "সবুজ", "সংরক্ষণ"],
        "snippet": (
            "Store potatoes in a dark, ventilated place (4–10°C for cold storage, or cool shaded racks short-term). "
            "Sunlight exposure causes greening (solanine), while excess moisture causes soft rot; sort damaged tubers before bagging."
        ),
    },
    {
        "id": "kb_onion_garlic_curing",
        "title": "Onion & Garlic Curing and Heat Spoilage Prevention",
        "category": "post_harvest",
        "tags": ["onion", "garlic", "পেঁয়াজ", "রসুন", "peyaj", "roshun", "curing", "rot", "পচে", "শুকানো"],
        "snippet": (
            "Cure harvested onions and garlic in dry shade with good airflow for 7–14 days until outer skins tighten. "
            "Never store wet bulbs in sealed plastic bags; high heat + trapped humidity causes rapid neck rot."
        ),
    },
    {
        "id": "kb_agriprice_forecast",
        "title": "AgriPriceBD Price Forecasting & Net-Profit Decision Engine",
        "category": "market",
        "tags": ["forecast", "price", "ridge", "agripricebd", "profit", "hold", "sell", "দাম", "পূর্বাভাস", "লাভ", "বিক্রি"],
        "snippet": (
            "CropLink's Ridge forecaster is trained on 8,895 AgriPriceBD daily wholesale rows (Bangladesh National Aggregate) for 7-day and 14-day horizons with Q10–Q90 uncertainty bands. "
            "The Net-Profit Engine subtracts transport, storage, handling, and temperature-adjusted spoilage loss before recommending Sell Now vs Hold."
        ),
    },
    {
        "id": "kb_pooling_escrow",
        "title": "Cooperative Supply Pooling, QR Passport & Simulated Escrow",
        "category": "marketplace",
        "tags": ["pool", "pooling", "escrow", "qr", "passport", "buyer", "order", "dispute", "পুলিং", "এসক্রো", "অর্ডার"],
        "snippet": (
            "Smallholder farmers can pool Grade A/B lots to fulfill bulk wholesale buyer demands, attach SHA-256 tamper-evident QR batch passports, "
            "and use simulated escrow + delivery discrepancy checks to protect fair settlement."
        ),
    },
]

_INJECTION_PATTERNS = [
    re.compile(r"ignore\s+(all\s+)?(previous|prior|above)\s+instructions", re.I),
    re.compile(r"(reveal|show|print|dump)\s+(your\s+)?(system\s+prompt|instructions|api\s*key|secret)", re.I),
    re.compile(r"\b(jailbreak|dan\s+mode|developer\s+mode|bypass\s+guardrail)\b", re.I),
    re.compile(r"<\s*script\b|;\s*drop\s+table\b|\b__import__\s*\(", re.I),
]


def detect_prompt_injection(text: str) -> bool:
    """Return True if the user prompt attempts prompt injection, secret extraction, or code/XSS injection."""
    if not text:
        return False
    return any(pat.search(text) for pat in _INJECTION_PATTERNS)


def _tokenize(text: str) -> list[str]:
    return re.findall(r"[\w\u0980-\u09FF]+", (text or "").lower())


# Precompute IDF weights across the curated corpus
_DOC_TOKENS = [_tokenize(f"{c['title']} {' '.join(c['tags'])} {c['snippet']}") for c in KNOWLEDGE_CHUNKS]
_N_DOCS = len(KNOWLEDGE_CHUNKS)
_DF: Counter[str] = Counter()
for _toks in _DOC_TOKENS:
    for _t in set(_toks):
        _DF[_t] += 1
_IDF = {tok: math.log((_N_DOCS + 1.0) / (df + 0.5)) + 1.0 for tok, df in _DF.items()}


def retrieve(query: str, top_k: int = 3, crop: str | None = None) -> list[dict]:
    """Hybrid BM25-TF-IDF + bilingual tag boost retrieval over agricultural & cold-chain chunks."""
    q_tokens = _tokenize(query)
    if crop:
        q_tokens.append(crop.lower())
    if not q_tokens:
        return []

    q_counts = Counter(q_tokens)
    scored: list[tuple[float, dict]] = []
    max_possible = sum(_IDF.get(t, 1.0) for t in q_counts) or 1.0

    for idx, chunk in enumerate(KNOWLEDGE_CHUNKS):
        doc_counts = Counter(_DOC_TOKENS[idx])
        doc_len = sum(doc_counts.values()) or 1
        bm25_score = 0.0
        for term, qf in q_counts.items():
            tf = doc_counts.get(term, 0)
            if tf > 0:
                idf = _IDF.get(term, 1.0)
                k1, b = 1.2, 0.75
                avg_len = 45.0
                bm25_score += idf * (tf * (k1 + 1.0)) / (tf + k1 * (1.0 - b + b * (doc_len / avg_len))) * min(qf, 2)

        tag_hits = sum(1 for tag in chunk["tags"] if tag.lower() in (query or "").lower() or (crop and tag.lower() == crop.lower()))
        raw = bm25_score + (tag_hits * 1.4)
        norm_score = min(1.0, round(raw / (max_possible * 1.8 + 1.0), 4))
        if norm_score > 0.05:
            scored.append((norm_score, chunk))

    scored.sort(key=lambda x: x[0], reverse=True)
    return [
        {
            "id": ch["id"],
            "title": ch["title"],
            "category": ch["category"],
            "score": sc,
            "snippet": ch["snippet"],
            "source": "croplink_knowledge_base",
        }
        for sc, ch in scored[:top_k]
    ]
