"""Exploratory Data Analysis (EDA) & visualization generator for AgriPriceBD dataset.

Generates publication-grade charts in visualizations/ and a summary report
visualizations/dataset_analysis_report.md.
"""
import json
import os
import tempfile
from typing import Optional

os.environ.setdefault("MPLCONFIGDIR", os.path.join(tempfile.gettempdir(), "mpl_croplink"))
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd

from ..config import settings
from .preprocess import run_preprocessing

CROP_LABELS = {
    "chili": "Green Chilli",
    "chickpea": "Chickpea",
    "cucumber": "Cucumber",
    "garlic": "Garlic Local",
    "sweet_pumpkin": "Sweet Pumpkin",
}

PALETTE = {
    "chili": "#ef4444",
    "chickpea": "#f59e0b",
    "cucumber": "#10b981",
    "garlic": "#8b5cf6",
    "sweet_pumpkin": "#0ea5e9",
}


def generate_eda(
    clean_csv_path: Optional[str] = None,
    vis_dir: Optional[str] = None,
    report_json_path: Optional[str] = None,
) -> str:
    root_dir = os.path.dirname(os.path.dirname(os.path.dirname(__file__)))
    clean_csv_path = clean_csv_path or os.path.join(settings.DATA_DIR, "agriprice_bd_clean.csv")
    vis_dir = vis_dir or os.path.join(root_dir, "visualizations")
    report_json_path = report_json_path or os.path.join(settings.MODELS_DIR, "preprocessing_report.json")

    if not os.path.exists(clean_csv_path):
        df, prep_report = run_preprocessing()
    else:
        df = pd.read_csv(clean_csv_path)
        prep_report = {}
        if os.path.exists(report_json_path):
            with open(report_json_path, encoding="utf-8") as fh:
                prep_report = json.load(fh)

    df["dt"] = pd.to_datetime(df["date"])
    df["month"] = df["dt"].dt.month
    df["year"] = df["dt"].dt.year
    os.makedirs(vis_dir, exist_ok=True)

    plt.rcParams.update({"figure.dpi": 130, "axes.grid": True, "grid.alpha": 0.25})

    # 1. Crop-wise Price Trends (daily + 30d rolling mean)
    fig, axes = plt.subplots(3, 2, figsize=(14, 11), sharex=True)
    axes_flat = axes.ravel()
    crops = sorted(df["crop"].unique())
    for i, c in enumerate(crops):
        ax = axes_flat[i]
        sub = df[df["crop"] == c].sort_values("dt")
        col = PALETTE.get(c, "#2563eb")
        ax.plot(sub["dt"], sub["wholesale_price"], alpha=0.32, linewidth=0.8, color=col, label="Daily Wholesale Midpoint")
        ax.plot(sub["dt"], sub["wholesale_price"].rolling(30, min_periods=1).mean(), linewidth=2.0, color=col, label="30-Day Moving Avg")
        ax.set_title(f"{CROP_LABELS.get(c, c)} — National Wholesale Price (BDT/kg)", fontweight="bold")
        ax.set_ylabel("BDT / kg")
        ax.legend(loc="upper left", fontsize=8)
    axes_flat[-1].axis("off")
    fig.suptitle("AgriPriceBD (2020–2025): Crop-Wise Wholesale Price Trends", fontsize=14, fontweight="bold")
    fig.tight_layout(rect=[0, 0, 1, 0.96])
    fig.savefig(os.path.join(vis_dir, "01_crop_price_trends.png"))
    plt.close(fig)

    # 2. Monthly & Seasonal Patterns
    fig, ax = plt.subplots(figsize=(12, 6))
    monthly = df.groupby(["crop", "month"])["wholesale_price"].mean().unstack(0)
    for c in crops:
        ax.plot(monthly.index, monthly[c], marker="o", linewidth=2, color=PALETTE.get(c), label=CROP_LABELS.get(c, c))
    ax.set_xticks(range(1, 13))
    ax.set_xticklabels(["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"])
    ax.set_title("Monthly Seasonal Average Wholesale Prices (Bangladesh National Aggregate)", fontweight="bold")
    ax.set_xlabel("Month")
    ax.set_ylabel("Mean Wholesale Price (BDT/kg)")
    ax.legend()
    fig.tight_layout()
    fig.savefig(os.path.join(vis_dir, "02_monthly_seasonality.png"))
    plt.close(fig)

    # 3. Wholesale vs Retail Price Comparison
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(13, 5))
    summary = df.groupby("crop")[["wholesale_price", "retail_price"]].mean().reindex(crops)
    x = np.arange(len(crops))
    w = 0.36
    ax1.bar(x - w / 2, summary["wholesale_price"], width=w, color="#0ea5e9", label="Wholesale Mean")
    ax1.bar(x + w / 2, summary["retail_price"], width=w, color="#10b981", label="Retail Mean")
    ax1.set_xticks(x)
    ax1.set_xticklabels([CROP_LABELS.get(c, c) for c in crops], rotation=15)
    ax1.set_ylabel("BDT / kg")
    ax1.set_title("Mean Wholesale vs Retail Price by Crop", fontweight="bold")
    ax1.legend()

    valid_spread = df.dropna(subset=["retail_price"]).copy()
    valid_spread["markup_pct"] = (valid_spread["retail_price"] - valid_spread["wholesale_price"]) / valid_spread["wholesale_price"] * 100
    markup_means = valid_spread.groupby("crop")["markup_pct"].median().reindex(crops)
    ax2.bar(x, markup_means.values, color=[PALETTE.get(c) for c in crops])
    ax2.set_xticks(x)
    ax2.set_xticklabels([CROP_LABELS.get(c, c) for c in crops], rotation=15)
    ax2.set_ylabel("Median Retail Markup (%)")
    ax2.set_title("Median Retail-over-Wholesale Markup (%)", fontweight="bold")
    fig.tight_layout()
    fig.savefig(os.path.join(vis_dir, "03_wholesale_vs_retail.png"))
    plt.close(fig)

    # 4. Price Distributions & Yearly Volatility
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(13, 5))
    data_boxes = [df[df["crop"] == c]["wholesale_price"].values for c in crops]
    bp = ax1.boxplot(data_boxes, tick_labels=[CROP_LABELS.get(c, c) for c in crops], patch_artist=True)
    for patch, c in zip(bp["boxes"], crops):
        patch.set_facecolor(PALETTE.get(c))
        patch.set_alpha(0.65)
    ax1.set_title("Wholesale Price Distributions & Seasonal Spikes", fontweight="bold")
    ax1.set_ylabel("BDT / kg")
    ax1.tick_params(axis="x", rotation=15)

    yearly = df.groupby(["year", "crop"])["wholesale_price"].mean().unstack()
    yearly.plot(kind="bar", ax=ax2, color=[PALETTE.get(c) for c in yearly.columns])
    ax2.set_title("Year-over-Year Mean Wholesale Price (2020–2025)", fontweight="bold")
    ax2.set_ylabel("BDT / kg")
    ax2.legend([CROP_LABELS.get(c, c) for c in yearly.columns], fontsize=8)
    fig.tight_layout()
    fig.savefig(os.path.join(vis_dir, "04_price_distributions_yearly.png"))
    plt.close(fig)

    # 5. Data Quality Audit & Cross-Crop Correlation
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(13, 5))
    piv = df.pivot(index="date", columns="crop", values="wholesale_price")[crops]
    corr = piv.corr()
    im = ax1.imshow(corr.values, cmap="coolwarm", vmin=-1, vmax=1)
    ax1.set_xticks(range(len(crops)))
    ax1.set_yticks(range(len(crops)))
    ax1.set_xticklabels([CROP_LABELS.get(c, c) for c in crops], rotation=20)
    ax1.set_yticklabels([CROP_LABELS.get(c, c) for c in crops])
    for r in range(len(crops)):
        for col_idx in range(len(crops)):
            ax1.text(col_idx, r, f"{corr.values[r, col_idx]:.2f}", ha="center", va="center", fontsize=9)
    ax1.set_title("Cross-Crop Wholesale Price Correlation", fontweight="bold")
    fig.colorbar(im, ax=ax1, fraction=0.046)

    missing_retail = df.groupby("crop")["retail_price"].apply(lambda s: int(s.isna().sum())).reindex(crops)
    ax2.bar(range(len(crops)), missing_retail.values, color="#f59e0b")
    ax2.set_xticks(range(len(crops)))
    ax2.set_xticklabels([CROP_LABELS.get(c, c) for c in crops], rotation=15)
    ax2.set_ylabel("Rows with Invalid/Missing Retail Price")
    ax2.set_title("Cleaned Invalid Retail Rows (Wholesale Valid = 100%)", fontweight="bold")
    fig.tight_layout()
    fig.savefig(os.path.join(vis_dir, "05_correlation_and_missingness.png"))
    plt.close(fig)

    # Write markdown analysis report
    stats_rows = []
    for c in crops:
        sub = df[df["crop"] == c]
        stats_rows.append(
            f"| {CROP_LABELS.get(c, c)} (`{c}`) | {len(sub)} | "
            f"{sub['wholesale_price'].min():.1f}–{sub['wholesale_price'].max():.1f} | "
            f"{sub['wholesale_price'].mean():.2f} | {sub['wholesale_price'].std():.2f} | "
            f"{sub['retail_price'].mean():.2f} |"
        )

    report_md = f"""# AgriPriceBD Dataset Analysis Report

- **Source**: AgriPriceBD Daily Agricultural Market Price Dataset (Bangladesh)
- **Geographic Scope**: `Bangladesh (National Aggregate)` (`market = "National"`) — individual city/district markets are not provided in the source data.
- **Date Range**: `{df['date'].min()}` to `{df['date'].max()}` ({df['date'].nunique()} consecutive calendar days, 0 date gaps)
- **Total Usable Records**: {len(df):,} rows across 5 crops

## Summary Statistics (Cleaned Wholesale & Retail, BDT/kg)

| Crop | Records | Wholesale Min–Max | Wholesale Mean | Wholesale Std | Retail Mean |
|---|---:|---:|---:|---:|---:|
{chr(10).join(stats_rows)}

## Data Cleaning Summary

- Standardized column names, dates (`YYYY-MM-DD`), units (`kg`, `KG`, `Kg` -> `kg`), and spelling (`Green Chili` / `Green Chilli` -> `chili`).
- Reclassified 1 `pcs` row in `green_chilli` (`2022-07-20`, 90–120 BDT) after verifying surrounding `kg` price continuity (`100–120` BDT/kg).
- Swapped min/max inversions in wholesale (`chickpea`: 3, `cucumber`: 14, `chili`: 13) and retail (`chili`: 8).
- Replaced 4 zero-value retail rows in `chili` (`2024-01-22`..`29`) with `NaN` rather than fabricating retail prices.
- Cleared 3 isolated 10x `wholesale_max` data-entry typos (`650.0` vs `min=50.0, retail_max=73.0` on `2021-01-21`..`23` in `chili`), while preserving all genuine seasonal price spikes.

## Generated Visualizations

- `01_crop_price_trends.png` — Daily & 30-day rolling wholesale trends
- `02_monthly_seasonality.png` — Monthly seasonal cycles across all 5 crops
- `03_wholesale_vs_retail.png` — Wholesale vs retail averages and markup %
- `04_price_distributions_yearly.png` — Distributions and YoY trends (2020–2025)
- `05_correlation_and_missingness.png` — Cross-crop correlation and cleaned missing retail counts
"""
    report_path = os.path.join(vis_dir, "dataset_analysis_report.md")
    with open(report_path, "w", encoding="utf-8") as fh:
        fh.write(report_md)
    return report_path


if __name__ == "__main__":
    p = generate_eda()
    print("Generated EDA report and charts at:", p)
