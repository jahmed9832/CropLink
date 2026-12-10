"""Training entrypoint: python -m app.ml.train_all

Runs real-data validation & preprocessing (AgriPriceBD), trains and benchmarks
forecasting models (Naive, Ridge, Random Forest, HistGradientBoosting), generates
EDA & test evaluation artifacts, and trains the photo grader.
"""
import json
import os

from ..config import settings


def ensure_models():
    need = [
        "forecaster.joblib",
        "latest_prices.json",
        "forecaster_metrics.json",
        "grader.joblib",
        "grader_metrics.json",
    ]
    if not all(os.path.exists(os.path.join(settings.MODELS_DIR, n)) for n in need):
        main()
        return True
    import sklearn
    for mfile in ("forecaster_metrics.json", "grader_metrics.json"):
        try:
            with open(os.path.join(settings.MODELS_DIR, mfile), encoding="utf-8") as fh:
                data = json.load(fh)
                if data.get("versions", {}).get("scikit-learn") != sklearn.__version__:
                    main()
                    return True
                if mfile == "forecaster_metrics.json" and data.get("data_source") == "synthetic":
                    main()
                    return True
        except Exception:
            main()
            return True
    return False


def main():
    from . import eda, forecaster, grader, preprocess

    print("1/4 Running real dataset preprocessing...")
    _, prep_report = preprocess.run_preprocessing()
    print(f"    Usable rows: {prep_report['total_usable_rows']} across {prep_report['crops']}")

    print("2/4 Generating EDA visualizations and dataset analysis report...")
    eda.generate_eda()

    print("3/4 Training & benchmarking price forecasting models (7d and 14d)...")
    fc_metrics = forecaster.train()
    print(json.dumps({
        "data_source": fc_metrics["data_source"],
        "geographic_scope": fc_metrics["geographic_scope"],
        "horizons": {
            h: {
                "selected_model": v["selected_model"],
                "mae_bdt": v["mae_bdt"],
                "rmse_bdt": v["rmse_bdt"],
                "mape_pct": v["mape_pct"],
                "n_test": v["n_test"],
            }
            for h, v in fc_metrics["horizons"].items()
        },
    }, indent=2))

    print("4/4 Training photo grader...")
    print(json.dumps(grader.train(), indent=2))


if __name__ == "__main__":
    main()
