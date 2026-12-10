# AgriPriceBD Dataset Analysis Report

- **Source**: AgriPriceBD Daily Agricultural Market Price Dataset (Bangladesh)
- **Geographic Scope**: `Bangladesh (National Aggregate)` (`market = "National"`) — individual city/district markets are not provided in the source data.
- **Date Range**: `2020-07-22` to `2025-06-04` (1779 consecutive calendar days, 0 date gaps)
- **Total Usable Records**: 8,895 rows across 5 crops

## Summary Statistics (Cleaned Wholesale & Retail, BDT/kg)

| Crop | Records | Wholesale Min–Max | Wholesale Mean | Wholesale Std | Retail Mean |
|---|---:|---:|---:|---:|---:|
| Chickpea (`chickpea`) | 1779 | 56.5–127.5 | 75.72 | 17.48 | 90.65 |
| Green Chilli (`chili`) | 1779 | 17.5–260.0 | 81.68 | 54.18 | 87.50 |
| Cucumber (`cucumber`) | 1779 | 15.0–90.0 | 34.68 | 12.10 | 45.78 |
| Garlic Local (`garlic`) | 1779 | 35.0–275.0 | 107.51 | 65.10 | 119.13 |
| Sweet Pumpkin (`sweet_pumpkin`) | 1779 | 9.0–49.5 | 21.86 | 7.07 | 25.32 |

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
