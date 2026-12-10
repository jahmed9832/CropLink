"""Agricultural price forecasting trained on real Bangladesh market data (AgriPriceBD).

Compares multiple time-series regression models (Naive Persistence, Ridge Regression,
Random Forest, HistGradientBoosting) using strict chronological Train / Validation / Test
splitting with embargo gaps to prevent future data leakage, plus expanding-window CV.
Separate models are trained and selected for 7-day and 14-day forecasting horizons.
"""
import json
import math
import os
import tempfile
from datetime import date, timedelta
from typing import Dict, List, Optional, Tuple

import joblib
import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingRegressor, RandomForestRegressor
from sklearn.linear_model import Ridge
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import StandardScaler

from ..config import settings
from ..engine.constants import BASE_PRICE, CROPS, MARKETS, NATIONAL_MARKET
from ..i18n import t
from .preprocess import DATA_SOURCE, GEOGRAPHIC_SCOPE, run_preprocessing

HORIZONS = (7, 14)
LAGS = (1, 3, 7, 14)
MIN_HISTORY = 31

# Legacy synthetic baseline constants used ONLY when ALLOW_SYNTHETIC_DATA=true
PEAK_DOY = {
    "tomato": 20, "potato": 80, "onion": 300, "brinjal": 200,
    "chili": 330, "cabbage": 340, "rice": 120,
    "chickpea": 90, "cucumber": 160, "garlic": 60, "sweet_pumpkin": 320,
}
MARKET_MULT = {
    "National": 1.00, "Dhaka": 1.08, "Chattogram": 1.04,
    "Rajshahi": 0.95, "Bogura": 0.93, "Khulna": 0.99,
}


def synthetic_prices(days=1825, seed=42, end=None):
    """Explicit synthetic fallback ONLY for tests/dev when ALLOW_SYNTHETIC_DATA=true."""
    rng = np.random.default_rng(seed)
    end = end or date.today()
    start = end - timedelta(days=days - 1)
    rows = []
    for crop in CROPS:
        for mk in MARKETS:
            noise, trend = 0.0, 1.0
            for i in range(days):
                d = start + timedelta(days=i)
                doy = d.timetuple().tm_yday
                seas1 = 0.28 * math.cos(2 * math.pi * (doy - PEAK_DOY.get(crop, 180)) / 365)
                seas2 = 0.08 * math.sin(4 * math.pi * (doy - 100) / 365)
                seas = 1.0 + seas1 + seas2
                noise = 0.94 * noise + rng.normal(0, 0.014)
                trend *= 1 + rng.normal(0.0001, 0.0012)
                spike = 1.0
                if rng.random() < 0.008:
                    spike = 1 + rng.uniform(0.08, 0.28)
                p = BASE_PRICE.get(crop, 50) * MARKET_MULT.get(mk, 1.0) * seas * trend * math.exp(noise) * spike
                rows.append((d.isoformat(), crop, mk, round(max(5.0, p), 2)))
    return pd.DataFrame(rows, columns=["date", "crop", "market", "price"])


def load_real_prices() -> Tuple[pd.DataFrame, str]:
    """Load validated real dataset (data/dam_prices.csv), running preprocessing if raw CSVs exist."""
    dam_path = os.path.join(settings.DATA_DIR, "dam_prices.csv")
    raw_dir = os.path.join(settings.DATA_DIR, "raw")
    if not os.path.exists(dam_path) and os.path.isdir(raw_dir):
        run_preprocessing()
    if not os.path.exists(dam_path):
        raise FileNotFoundError(
            f"Real price dataset not found at {dam_path}. "
            "Place AgriPriceBD CSVs in data/raw/ and run `python -m app.ml.preprocess`."
        )
    df = pd.read_csv(dam_path)
    need = {"date", "crop", "market", "price"}
    if not need.issubset(df.columns):
        raise ValueError(f"Dataset {dam_path} missing required columns: {sorted(need - set(df.columns))}")
    df = df[list(need)].dropna().copy()
    df["price"] = pd.to_numeric(df["price"], errors="coerce")
    df = df[df["price"] > 0].copy()
    if df.empty:
        raise ValueError(f"Dataset {dam_path} contains zero valid positive price records")
    return df, DATA_SOURCE


def features(prices: List[float], d: date, crop: str, market: str) -> List[float]:
    """Build strictly causal lag/rolling/seasonal features using prices up to date `d` only."""
    p = float(prices[-1])
    f = [p / float(prices[-1 - l]) for l in LAGS]

    w7 = prices[-7:]
    w14 = prices[-14:]
    w30 = prices[-30:]
    m7 = float(np.mean(w7))
    m14 = float(np.mean(w14))
    m30 = float(np.mean(w30))
    lo30 = float(np.min(w30))
    hi30 = float(np.max(w30))

    f.append(p / max(1e-6, m7))
    f.append(p / max(1e-6, m14))
    f.append(p / max(1e-6, m30))
    f.append(float(np.std(w7)) / max(1e-6, p))
    f.append(float(np.std(w14)) / max(1e-6, p))
    f.append((m7 - m30) / max(1e-6, m30))
    f.append((p - lo30) / max(1e-6, hi30 - lo30))

    doy = d.timetuple().tm_yday
    f += [
        math.sin(2 * math.pi * doy / 365.0),
        math.cos(2 * math.pi * doy / 365.0),
        math.sin(4 * math.pi * doy / 365.0),
        math.cos(4 * math.pi * doy / 365.0),
    ]
    f += [1.0 if crop == c else 0.0 for c in CROPS]
    f += [1.0 if market == m else 0.0 for m in MARKETS]
    return f


def _make_candidates():
    return {
        "naive_persistence": None,
        "ridge": lambda: Pipeline([("scaler", StandardScaler()), ("model", Ridge(alpha=10.0))]),
        "random_forest": lambda: RandomForestRegressor(
            n_estimators=180, max_depth=12, min_samples_leaf=5, random_state=42, n_jobs=-1
        ),
        "hist_gradient_boosting": lambda: HistGradientBoostingRegressor(
            max_iter=250, learning_rate=0.05, max_depth=5, min_samples_leaf=20,
            l2_regularization=1.0, random_state=42,
        ),
    }


def _eval_metrics(p_cur: np.ndarray, p_true: np.ndarray, pred_lr: np.ndarray) -> Dict[str, float]:
    pred_lr = np.clip(pred_lr, -1.5, 1.5)
    p_pred = p_cur * np.exp(pred_lr)
    err = p_pred - p_true
    mae = float(np.mean(np.abs(err)))
    rmse = float(np.sqrt(np.mean(err ** 2)))
    mape = float(np.mean(np.abs(err) / np.maximum(1e-6, p_true)) * 100.0)
    return {"mae_bdt": round(mae, 2), "rmse_bdt": round(rmse, 2), "mape_pct": round(mape, 2)}


def _save_actual_vs_predicted_plot(test_records: Dict[int, Dict], vis_dir: str) -> None:
    """Save chronological held-out test set Actual vs Predicted comparison chart."""
    try:
        os.environ.setdefault("MPLCONFIGDIR", os.path.join(tempfile.gettempdir(), "mpl_croplink"))
        import matplotlib
        matplotlib.use("Agg")
        import matplotlib.pyplot as plt
    except Exception:
        return

    os.makedirs(vis_dir, exist_ok=True)
    fig, axes = plt.subplots(2, 1, figsize=(13, 9), sharex=False)
    for ax, h in zip(axes, HORIZONS):
        rec = test_records.get(h)
        if not rec:
            continue
        dfp = pd.DataFrame({
            "date": pd.to_datetime(rec["dates"]),
            "crop": rec["crops"],
            "actual": rec["actual"],
            "pred": rec["pred"],
        })
        for crop_name, g in dfp.groupby("crop"):
            g = g.sort_values("date")
            ax.plot(g["date"], g["actual"], linewidth=1.4, label=f"{crop_name} actual")
            ax.plot(g["date"], g["pred"], linestyle="--", linewidth=1.2, alpha=0.85, label=f"{crop_name} pred")
        ax.set_title(f"Held-Out Test Set: Actual vs Predicted ({h}-Day Horizon, Best: {rec['model_name']})", fontweight="bold")
        ax.set_ylabel("Wholesale Price (BDT/kg)")
        ax.grid(True, alpha=0.25)
        ax.legend(ncol=5, fontsize=7.5, loc="upper left")
    fig.tight_layout()
    fig.savefig(os.path.join(vis_dir, "06_actual_vs_predicted_test.png"))
    plt.close(fig)


def train(df: Optional[pd.DataFrame] = None, source: Optional[str] = None, save_plots: bool = True) -> Dict:
    """Train & benchmark models chronologically for 7-day and 14-day forecasting."""
    if df is None:
        df, source = load_real_prices()
    else:
        source = source or DATA_SOURCE

    df = df.copy()
    df["date"] = pd.to_datetime(df["date"])

    X = {h: [] for h in HORIZONS}
    y = {h: [] for h in HORIZONS}
    dates = {h: [] for h in HORIZONS}
    crops_h = {h: [] for h in HORIZONS}
    p_cur_h = {h: [] for h in HORIZONS}
    p_true_h = {h: [] for h in HORIZONS}

    for (crop, mk), g in df.groupby(["crop", "market"]):
        g = g.sort_values("date")
        pr = g["price"].tolist()
        ds = g["date"].dt.date.tolist()
        if len(pr) < MIN_HISTORY + max(HORIZONS):
            continue
        for i in range(MIN_HISTORY - 1, len(pr) - max(HORIZONS)):
            f = features(pr[: i + 1], ds[i], crop, mk)
            for h in HORIZONS:
                X[h].append(f)
                y[h].append(math.log(pr[i + h] / pr[i]))
                dates[h].append(ds[i])
                crops_h[h].append(crop)
                p_cur_h[h].append(pr[i])
                p_true_h[h].append(pr[i + h])

    if not any(X[h] for h in HORIZONS):
        raise ValueError("Insufficient historical observations to build forecasting features")

    models = {}
    test_plot_records = {}
    metrics: Dict = {
        "data_source": source,
        "geographic_scope": GEOGRAPHIC_SCOPE,
        "market_identifier": NATIONAL_MARKET,
        "target": "wholesale_midpoint_bdt_per_kg",
        "split_protocol": "chronological_70_15_15_with_embargo_gap",
        "horizons": {},
        "model_comparison": {},
    }

    candidates = _make_candidates()

    for h in HORIZONS:
        Xh = np.array(X[h], dtype=float)
        yh = np.array(y[h], dtype=float)
        dh = np.array(dates[h])
        ch = np.array(crops_h[h])
        pc = np.array(p_cur_h[h], dtype=float)
        pt = np.array(p_true_h[h], dtype=float)

        unique_dates = np.sort(np.unique(dh))
        n_dates = len(unique_dates)
        tr_end_idx = int(n_dates * 0.70)
        val_end_idx = int(n_dates * 0.85)

        tr_cutoff = unique_dates[max(0, tr_end_idx - h)]
        val_start = unique_dates[tr_end_idx]
        val_cutoff = unique_dates[max(tr_end_idx, val_end_idx - h)]
        test_start = unique_dates[val_end_idx]

        tr_mask = dh <= tr_cutoff
        val_mask = (dh >= val_start) & (dh <= val_cutoff)
        te_mask = dh >= test_start

        comp_table: Dict[str, Dict] = {}
        best_name = None
        best_val_rmse = float("inf")
        best_val_mae = float("inf")
        best_val_res = None
        best_te_pred = None

        # Expanding-window chronological CV folds inside Train+Val (dh <= val_cutoff)
        tv_dates = np.sort(np.unique(dh[dh <= val_cutoff]))
        cv_folds = []
        for frac in (0.50, 0.65, 0.80):
            split_i = int(len(tv_dates) * frac)
            if split_i > h and split_i < len(tv_dates) - 5:
                f_tr = dh <= tv_dates[split_i - h]
                f_va = (dh >= tv_dates[split_i]) & (dh <= tv_dates[min(len(tv_dates) - 1, split_i + int(len(tv_dates) * 0.15))])
                if f_tr.sum() >= 50 and f_va.sum() >= 20:
                    cv_folds.append((f_tr, f_va))

        for name, builder in candidates.items():
            if builder is None:
                pred_val = np.zeros(int(val_mask.sum()), dtype=float)
                pred_te = np.zeros(int(te_mask.sum()), dtype=float)
                cv_rmses = [
                    _eval_metrics(pc[va], pt[va], np.zeros(int(va.sum())))["rmse_bdt"]
                    for _, va in cv_folds
                ]
            else:
                m = builder()
                m.fit(Xh[tr_mask], yh[tr_mask])
                pred_val = m.predict(Xh[val_mask])
                pred_te = m.predict(Xh[te_mask])
                cv_rmses = []
                for f_tr, f_va in cv_folds:
                    m_cv = builder()
                    m_cv.fit(Xh[f_tr], yh[f_tr])
                    cv_rmses.append(_eval_metrics(pc[f_va], pt[f_va], m_cv.predict(Xh[f_va]))["rmse_bdt"])

            val_m = _eval_metrics(pc[val_mask], pt[val_mask], pred_val)
            te_m = _eval_metrics(pc[te_mask], pt[te_mask], pred_te)
            comp_table[name] = {
                "validation": val_m,
                "test": te_m,
                "cv_mean_rmse_bdt": round(float(np.mean(cv_rmses)), 2) if cv_rmses else None,
            }

            if (val_m["rmse_bdt"] < best_val_rmse) or (
                val_m["rmse_bdt"] == best_val_rmse and val_m["mae_bdt"] < best_val_mae
            ):
                best_val_rmse = val_m["rmse_bdt"]
                best_val_mae = val_m["mae_bdt"]
                best_name = name
                best_val_res = yh[val_mask] - pred_val
                best_te_pred = pred_te

        # Fit selected winning model on all available chronological data up to latest date
        win_builder = candidates[best_name]
        if win_builder is None:
            final_model = None
        else:
            final_model = win_builder()
            final_model.fit(Xh, yh)

        # Out-of-sample conformal residual quantiles from validation residuals
        q10 = float(np.quantile(best_val_res, 0.10))
        q90 = float(np.quantile(best_val_res, 0.90))

        # Per-crop held-out test metrics for winning model
        per_crop_test = {}
        te_crops = ch[te_mask]
        te_pc = pc[te_mask]
        te_pt = pt[te_mask]
        for crop_name in sorted(np.unique(te_crops)):
            cmask = te_crops == crop_name
            per_crop_test[str(crop_name)] = _eval_metrics(te_pc[cmask], te_pt[cmask], best_te_pred[cmask])

        models[h] = {
            "model": final_model,
            "model_name": best_name,
            "q10": q10,
            "q90": q90,
        }

        naive_te = comp_table["naive_persistence"]["test"]
        win_te = comp_table[best_name]["test"]
        metrics["model_comparison"][str(h)] = comp_table
        metrics["horizons"][str(h)] = {
            "selected_model": best_name,
            "mae_bdt": win_te["mae_bdt"],
            "rmse_bdt": win_te["rmse_bdt"],
            "mape_pct": win_te["mape_pct"],
            "mape_naive_pct": naive_te["mape_pct"],
            "rmse_naive_bdt": naive_te["rmse_bdt"],
            "validation_q10_log": round(q10, 4),
            "validation_q90_log": round(q90, 4),
            "n_train": int(tr_mask.sum()),
            "n_val": int(val_mask.sum()),
            "n_test": int(te_mask.sum()),
            "test_date_min": str(dh[te_mask].min()),
            "test_date_max": str(dh[te_mask].max()),
            "per_crop_test": per_crop_test,
        }

        test_plot_records[h] = {
            "dates": [d.isoformat() for d in dh[te_mask]],
            "crops": te_crops.tolist(),
            "actual": te_pt.tolist(),
            "pred": (te_pc * np.exp(np.clip(best_te_pred, -1.5, 1.5))).tolist(),
            "model_name": best_name,
        }

    import sklearn
    metrics["versions"] = {
        "scikit-learn": sklearn.__version__,
        "numpy": np.__version__,
        "pandas": pd.__version__,
        "joblib": joblib.__version__,
    }
    metrics["crops_trained"] = sorted(df["crop"].unique().tolist())
    metrics["markets_trained"] = sorted(df["market"].unique().tolist())
    metrics["date_min"] = str(df["date"].dt.date.min())
    metrics["date_max"] = str(df["date"].dt.date.max())

    # Store real latest series (last 180 days per crop|market)
    latest = {}
    for (crop, mk), g in df.groupby(["crop", "market"]):
        g = g.sort_values("date").tail(180)
        latest[f"{crop}|{mk}"] = [[str(d.date()), float(p)] for d, p in zip(g["date"], g["price"])]

    os.makedirs(settings.MODELS_DIR, exist_ok=True)
    joblib.dump(models, os.path.join(settings.MODELS_DIR, "forecaster.joblib"))
    with open(os.path.join(settings.MODELS_DIR, "latest_prices.json"), "w", encoding="utf-8") as fh:
        json.dump(latest, fh)
    with open(os.path.join(settings.MODELS_DIR, "forecaster_metrics.json"), "w", encoding="utf-8") as fh:
        json.dump(metrics, fh, indent=2)

    if save_plots:
        root_dir = os.path.dirname(os.path.dirname(os.path.dirname(__file__)))
        _save_actual_vs_predicted_plot(test_plot_records, os.path.join(root_dir, "visualizations"))

    return metrics


class Forecaster:
    def __init__(self):
        self.models = joblib.load(os.path.join(settings.MODELS_DIR, "forecaster.joblib"))
        with open(os.path.join(settings.MODELS_DIR, "latest_prices.json"), encoding="utf-8") as fh:
            self.latest = json.load(fh)
        with open(os.path.join(settings.MODELS_DIR, "forecaster_metrics.json"), encoding="utf-8") as fh:
            self.metrics = json.load(fh)

        import sklearn
        saved_sklearn = self.metrics.get("versions", {}).get("scikit-learn")
        if saved_sklearn and saved_sklearn != sklearn.__version__:
            raise RuntimeError(
                f"Forecaster scikit-learn version mismatch: model was trained on {saved_sklearn}, current is {sklearn.__version__}"
            )
        self._synthetic_cache: Optional[Dict[str, List]] = None

    def real_series(self, crop: str, market: str):
        """Return real bundled historical series ONLY when an exact real match exists."""
        return self.latest.get(f"{crop}|{market}")

    def bundled_series(self, crop: str, market: str):
        """Return real bundled series if available; synthetic fallback ONLY when explicitly enabled."""
        real = self.real_series(crop, market)
        if real is not None:
            return real
        if not getattr(settings, "ALLOW_SYNTHETIC_DATA", False):
            return None
        if self._synthetic_cache is None:
            sdf = synthetic_prices(days=180)
            cache = {}
            for (c, mk), g in sdf.groupby(["crop", "market"]):
                g = g.sort_values("date").tail(120)
                cache[f"{c}|{mk}"] = [[str(d), float(p)] for d, p in zip(g["date"], g["price"])]
            self._synthetic_cache = cache
        return self._synthetic_cache.get(f"{crop}|{market}")

    def forecast(self, crop: str, market: str, series, as_of=None):
        """series: [[date, price], ...] oldest->latest. Returns h7/h14 low/base/high."""
        if not series or len(series) < MIN_HISTORY:
            raise ValueError(t("fc.short", n=MIN_HISTORY))
        prices = [float(p) for _, p in series]
        d = as_of or date.fromisoformat(str(series[-1][0])[:10])
        f = np.array([features(prices, d, crop, market)])
        p = prices[-1]
        out = {"current_price": round(p, 2), "as_of": str(d)}
        selected_models = {}
        for h in HORIZONS:
            m = self.models[h]
            mdl = m["model"]
            lr = 0.0 if mdl is None else float(np.clip(mdl.predict(f)[0], -1.5, 1.5))
            lo_lr = min(lr + m["q10"], lr)
            hi_lr = max(lr + m["q90"], lr)
            out[f"h{h}"] = {
                "low": round(p * math.exp(lo_lr), 2),
                "base": round(p * math.exp(lr), 2),
                "high": round(p * math.exp(hi_lr), 2),
            }
            selected_models[f"h{h}"] = m.get("model_name", "hist_gradient_boosting")
        b7 = out["h7"]["base"]
        out["trend"] = "up" if b7 > p * 1.03 else "down" if b7 < p * 0.97 else "flat"
        out["data_points_used"] = len(prices)
        out["metrics"] = {k: v for k, v in self.metrics["horizons"].items()}
        out["data_source"] = self.metrics.get("data_source")
        out["geographic_scope"] = self.metrics.get("geographic_scope", GEOGRAPHIC_SCOPE)
        out["selected_models"] = selected_models
        out["note"] = t("fc.note")
        return out
