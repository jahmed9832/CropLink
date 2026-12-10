"""Reusable preprocessing pipeline for AgriPriceBD daily Bangladesh price datasets.

Standardizes raw CSV files from data/raw/ into:
  - data/agriprice_bd_clean.csv  (full wholesale + retail cleaned dataset)
  - data/dam_prices.csv          (date,crop,market,price standardized schema)
  - models/preprocessing_report.json (auditable log of every cleaning decision)
"""
import glob
import json
import os
from typing import Dict, List, Optional, Tuple

import numpy as np
import pandas as pd

from ..config import settings

RAW_CROP_MAP = {
    "chickpea": "chickpea",
    "cucumber": "cucumber",
    "garlic local": "garlic",
    "garlic": "garlic",
    "green chili": "chili",
    "green chilli": "chili",
    "sweet pumpkin": "sweet_pumpkin",
}

NATIONAL_MARKET = "National"
GEOGRAPHIC_SCOPE = "Bangladesh (National Aggregate)"
DATA_SOURCE = "AgriPriceBD"

REQUIRED_RAW_COLS = {
    "date",
    "product name",
    "measurement",
    "wholesale price minimum",
    "wholesale price maximum",
    "retail price minimum",
    "retail price maximum",
}


def _clean_single_df(df: pd.DataFrame, filename: str) -> Tuple[pd.DataFrame, Dict]:
    """Validate and clean one raw AgriPriceBD CSV dataframe, logging all decisions."""
    df = df.copy()
    df.columns = [str(c).strip().lower() for c in df.columns]
    missing_cols = REQUIRED_RAW_COLS - set(df.columns)
    if missing_cols:
        raise ValueError(f"{filename} missing required columns: {sorted(missing_cols)}")

    log: Dict = {
        "file": filename,
        "raw_rows": int(len(df)),
        "product_variants_seen": df["product name"].astype(str).str.strip().value_counts().to_dict(),
        "measurement_variants_seen": df["measurement"].astype(str).str.strip().value_counts().to_dict(),
    }

    # 1. Parse and validate dates
    df["date"] = pd.to_datetime(df["date"], errors="coerce")
    bad_dates = int(df["date"].isna().sum())
    if bad_dates:
        df = df.dropna(subset=["date"])
    log["invalid_dates_dropped"] = bad_dates

    # 2. Standardize crop names
    raw_prod = df["product name"].astype(str).str.strip().str.lower()
    df["crop"] = raw_prod.map(RAW_CROP_MAP)
    unmapped = int(df["crop"].isna().sum())
    if unmapped:
        df = df.dropna(subset=["crop"])
    log["unmapped_crops_dropped"] = unmapped
    log["standardized_crop"] = str(df["crop"].iloc[0]) if len(df) else None

    # 3. Sort chronologically and remove duplicate dates
    df = df.sort_values("date").reset_index(drop=True)
    dup_dates = int(df.duplicated(subset=["date", "crop"]).sum())
    if dup_dates:
        df = df.drop_duplicates(subset=["date", "crop"], keep="last").reset_index(drop=True)
    log["duplicate_dates_removed"] = dup_dates

    # 4. Standardize measurement units ('kg', 'KG', 'Kg' -> 'kg'; verify 'pcs' continuity)
    meas_clean = df["measurement"].astype(str).str.strip().str.lower()
    pcs_mask = meas_clean == "pcs"
    pcs_count = int(pcs_mask.sum())
    pcs_reclassified = 0
    if pcs_count:
        w_approx = (pd.to_numeric(df["wholesale price minimum"], errors="coerce")
                    + pd.to_numeric(df["wholesale price maximum"], errors="coerce")) / 2.0
        kg_median = float(w_approx[~pcs_mask].median())
        for idx in df.index[pcs_mask]:
            val = float(w_approx.loc[idx]) if pd.notna(w_approx.loc[idx]) else 0.0
            if 0.2 * kg_median <= val <= 5.0 * kg_median:
                meas_clean.loc[idx] = "kg"
                pcs_reclassified += 1
    df["measurement"] = meas_clean
    non_kg_dropped = int((df["measurement"] != "kg").sum())
    if non_kg_dropped:
        df = df[df["measurement"] == "kg"].copy()
    log["pcs_rows_seen"] = pcs_count
    log["pcs_reclassified_to_kg_by_price_continuity"] = pcs_reclassified
    log["non_kg_rows_dropped"] = non_kg_dropped

    # 5. Coerce price columns to numeric
    df["wholesale_min"] = pd.to_numeric(df["wholesale price minimum"], errors="coerce")
    df["wholesale_max"] = pd.to_numeric(df["wholesale price maximum"], errors="coerce")
    df["retail_min"] = pd.to_numeric(df["retail price minimum"], errors="coerce")
    df["retail_max"] = pd.to_numeric(df["retail price maximum"], errors="coerce")

    # 6. Identify and handle <= 0 invalid prices (do not fabricate retail prices)
    w_nonpos = int(((df["wholesale_min"] <= 0) | (df["wholesale_max"] <= 0)).sum())
    df.loc[df["wholesale_min"] <= 0, "wholesale_min"] = np.nan
    df.loc[df["wholesale_max"] <= 0, "wholesale_max"] = np.nan

    r_nonpos = int(((df["retail_min"] <= 0) | (df["retail_max"] <= 0)).sum())
    df.loc[df["retail_min"] <= 0, "retail_min"] = np.nan
    df.loc[df["retail_max"] <= 0, "retail_max"] = np.nan
    log["wholesale_nonpositive_set_nan"] = w_nonpos
    log["retail_nonpositive_set_nan"] = r_nonpos

    # 7. Fix min > max inversions by swapping bounds
    w_inv_mask = (df["wholesale_min"].notna() & df["wholesale_max"].notna()
                  & (df["wholesale_min"] > df["wholesale_max"]))
    w_inv_count = int(w_inv_mask.sum())
    if w_inv_count:
        w_hi = df.loc[w_inv_mask, "wholesale_min"].copy()
        w_lo = df.loc[w_inv_mask, "wholesale_max"].copy()
        df.loc[w_inv_mask, "wholesale_min"] = w_lo
        df.loc[w_inv_mask, "wholesale_max"] = w_hi

    r_inv_mask = (df["retail_min"].notna() & df["retail_max"].notna()
                  & (df["retail_min"] > df["retail_max"]))
    r_inv_count = int(r_inv_mask.sum())
    if r_inv_count:
        r_hi = df.loc[r_inv_mask, "retail_min"].copy()
        r_lo = df.loc[r_inv_mask, "retail_max"].copy()
        df.loc[r_inv_mask, "retail_min"] = r_lo
        df.loc[r_inv_mask, "retail_max"] = r_hi

    log["wholesale_min_max_swapped"] = w_inv_count
    log["retail_min_max_swapped"] = r_inv_count

    # 8. Detect isolated data-entry typos in wholesale_max (e.g., 650 vs min=50 and retail_max=73)
    # Only flags extreme 5x+ discrepancy against BOTH wholesale_min and retail_max;
    # genuine seasonal spikes (where retail also rises) are preserved intact.
    typo_mask = (
        df["wholesale_max"].notna()
        & df["wholesale_min"].notna()
        & df["retail_max"].notna()
        & (df["wholesale_max"] > 5.0 * df["wholesale_min"])
        & (df["wholesale_max"] > 5.0 * df["retail_max"])
    )
    typo_count = int(typo_mask.sum())
    typo_dates = [d.strftime("%Y-%m-%d") for d in df.loc[typo_mask, "date"]]
    if typo_count:
        df.loc[typo_mask, "wholesale_max"] = np.nan
    log["wholesale_max_extreme_typos_cleared"] = typo_count
    log["wholesale_max_extreme_typo_dates"] = typo_dates

    # 9. Compute wholesale & retail representative prices without fabricating missing retail
    # If wholesale_max was cleared as an isolated typo, use wholesale_min as conservative observation
    df["wholesale_price"] = df[["wholesale_min", "wholesale_max"]].mean(axis=1).round(2)
    df["retail_price"] = np.where(
        df["retail_min"].notna() & df["retail_max"].notna(),
        ((df["retail_min"] + df["retail_max"]) / 2.0).round(2),
        np.nan,
    )
    df["wholesale_spread"] = (df["wholesale_max"] - df["wholesale_min"]).round(2)
    df["retail_spread"] = (df["retail_max"] - df["retail_min"]).round(2)

    # Drop any row lacking a valid wholesale_price
    invalid_w = int(df["wholesale_price"].isna().sum())
    df = df.dropna(subset=["wholesale_price"]).copy()
    log["rows_dropped_missing_wholesale"] = invalid_w

    # 10. Tag IQR high/low seasonal spike flags (informational only; spikes are NOT deleted)
    q1 = float(df["wholesale_price"].quantile(0.25))
    q3 = float(df["wholesale_price"].quantile(0.75))
    iqr = q3 - q1
    iqr_outliers = int(((df["wholesale_price"] < q1 - 1.5 * iqr)
                        | (df["wholesale_price"] > q3 + 1.5 * iqr)).sum())
    log["iqr_seasonal_spikes_preserved"] = iqr_outliers

    # 11. Geographic & source metadata (never misrepresent National as individual city market)
    df["market"] = NATIONAL_MARKET
    df["geographic_scope"] = GEOGRAPHIC_SCOPE
    df["data_source"] = DATA_SOURCE
    df["price_type"] = "wholesale_midpoint"
    df["price"] = df["wholesale_price"]
    df["date"] = df["date"].dt.strftime("%Y-%m-%d")

    cols = [
        "date", "crop", "market", "price", "measurement",
        "wholesale_min", "wholesale_max", "wholesale_price", "wholesale_spread",
        "retail_min", "retail_max", "retail_price", "retail_spread",
        "price_type", "geographic_scope", "data_source",
    ]
    df = df[cols].sort_values("date").reset_index(drop=True)
    log["usable_rows"] = int(len(df))
    log["date_min"] = str(df["date"].iloc[0]) if len(df) else None
    log["date_max"] = str(df["date"].iloc[-1]) if len(df) else None
    return df, log


def run_preprocessing(
    raw_dir: Optional[str] = None,
    data_dir: Optional[str] = None,
    models_dir: Optional[str] = None,
) -> Tuple[pd.DataFrame, Dict]:
    """Load all raw CSV files from data/raw/, clean, validate, and export standardized CSVs."""
    data_dir = data_dir or settings.DATA_DIR
    raw_dir = raw_dir or os.path.join(data_dir, "raw")
    models_dir = models_dir or settings.MODELS_DIR

    csv_files = sorted(glob.glob(os.path.join(raw_dir, "*.csv")))
    if not csv_files:
        raise FileNotFoundError(f"No raw CSV datasets found in {raw_dir}")

    cleaned_frames: List[pd.DataFrame] = []
    per_file_logs: List[Dict] = []

    for path in csv_files:
        raw_df = pd.read_csv(path)
        clean_df, log = _clean_single_df(raw_df, os.path.basename(path))
        cleaned_frames.append(clean_df)
        per_file_logs.append(log)

    combined = pd.concat(cleaned_frames, ignore_index=True)
    combined = combined.sort_values(["crop", "date"]).reset_index(drop=True)

    os.makedirs(data_dir, exist_ok=True)
    os.makedirs(models_dir, exist_ok=True)

    clean_path = os.path.join(data_dir, "agriprice_bd_clean.csv")
    dam_path = os.path.join(data_dir, "dam_prices.csv")
    report_path = os.path.join(models_dir, "preprocessing_report.json")

    combined.to_csv(clean_path, index=False)
    combined[["date", "crop", "market", "price"]].to_csv(dam_path, index=False)

    report = {
        "data_source": DATA_SOURCE,
        "geographic_scope": GEOGRAPHIC_SCOPE,
        "market_identifier": NATIONAL_MARKET,
        "target_price_definition": "wholesale_midpoint = mean(wholesale_min, wholesale_max) in BDT/kg",
        "total_raw_rows": int(sum(x["raw_rows"] for x in per_file_logs)),
        "total_usable_rows": int(len(combined)),
        "crops": sorted(combined["crop"].unique().tolist()),
        "date_min": str(combined["date"].min()),
        "date_max": str(combined["date"].max()),
        "files": per_file_logs,
        "outputs": {
            "clean_dataset": clean_path,
            "standardized_dam_prices": dam_path,
        },
    }
    with open(report_path, "w", encoding="utf-8") as fh:
        json.dump(report, fh, indent=2)

    return combined, report


if __name__ == "__main__":
    df, rep = run_preprocessing()
    print(json.dumps(rep, indent=2))
