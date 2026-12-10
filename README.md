# AgriSphere FairMarket - Backend

AI-powered fair-price market access and demand intelligence for smallholder farmers (Bangladesh first).
One FastAPI service backed by MongoDB. The **decision engine** (`POST /decision/net-profit`) is the core:
it compares selling now, waiting, and buyer offers by *estimated net income*, with a downside/base/best range.

- Live API docs: `<BASE_URL>/docs` (Swagger) - machine-readable spec: `<BASE_URL>/openapi.json`
- For the frontend team: **`docs/API_GUIDE.md`** (screen-to-endpoint map, request/response examples, roles, languages)
  and ready-made clients in `clients/flutter` and `clients/react`.

## Features

| Area | Endpoints |
|---|---|
| Auth (register/login, JWT, roles: farmer / buyer / admin) | `POST /auth/register`, `POST /auth/login`, `GET/PUT /auth/me` |
| Net-profit decision engine | `POST /decision/net-profit` |
| Price forecast (7/14 days, with range), history, today's prices | `GET /forecast`, `GET /prices/history`, `GET /prices/today` |
| Photo grading A/B/C with confidence, batch + QR passport | `POST /grade`, `POST /batches/from-photo`, `GET /batches/{id}/passport` |
| Harvest lots, buyer demands, matching with fairness indicator | `POST /lots`, `POST /demands`, `GET /lots/{id}/offers` |
| Cooperative supply pooling | `POST /pool/plan`, `POST /orders` |
| Negotiation: minimum price + counter-offer drafts (BN/EN) | `POST /negotiation/counter-offer` |
| Quality dispute evidence | `POST /orders/{id}/delivery`, `GET /orders/{id}/evidence`, `POST /orders/{id}/dispute/resolve` (admin) |
| Buyer reliability score ("limited history" for new buyers) | `GET /buyers/{id}/reliability` |
| Simulated escrow payment | `POST /orders/{id}/payment` |
| Loss prevention | `POST /loss/assess` |
| Price alerts | `GET /alerts/price`, `GET /alerts/scan`, `POST /alerts/watch`, `GET /alerts/farmer/{id}` |
| Demand radar (confirmed vs predicted) | `GET /demand-radar` |
| Bangla/English text assistant (multi-turn, with suggestions) | `POST /assistant/chat` |
| Weather (OpenWeatherMap, optional) | `GET /weather` |
| Dashboards (farmer, buyer, admin) | `GET /dashboard/farmer/{id}`, `/dashboard/buyer/{id}`, `/dashboard/admin` |

## Languages (Bangla / English)
Send `Accept-Language: bn` or `en` (or `?lang=en`) and every user-facing text in the response - decision explanations,
alerts, assistant replies, errors, dispute reports - comes back in that language. Default is `bn`
(set `DEFAULT_LANG=en` to change it). Dropdown labels (crops, markets, grades, statuses) are in `GET /meta`.
See `docs/API_GUIDE.md`, section "Languages".

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `MONGODB_URI` | yes | MongoDB connection string (without it the app uses an in-memory database, for local demos only) |
| `JWT_SECRET` | yes (production) | Secret used to sign login tokens. Use a long random string and never change it casually |
| `PYTHON_VERSION` | Render | `3.12.3` |
| `SEED_DEMO` | no | `true` creates demo accounts and sample data at startup. Set `false` in production |
| `ADMIN_PHONE`, `ADMIN_PASSWORD` | no | Creates your own admin account |
| `OPENWEATHER_API_KEY` | no | Enables real weather. Without it the engine uses Open-Meteo or default fallback |
| `GEMINI_API_KEY` | no | Enables Google Gemini assistant for conversational chat |
| `GEMINI_MODEL` | no | Gemini model name (default: gemini-2.5-flash) |
| `ALLOW_SYNTHETIC_DATA` | no | `false` in production (503 on bundled data); `true` in local dev/tests |
| `DEFAULT_LANG` | no | `bn` (default) or `en` |
| `API_KEY` | no | Leave empty. If set, every request needs an `X-API-Key` header |
| `ALLOWED_ORIGINS` | no | CORS origins, set to specific front-end domain in production |

Never commit real values of these variables. Set them in the Render dashboard (or your shell for local runs).

## Run locally
```
python -m venv .venv
.venv\Scripts\Activate.ps1          # Windows PowerShell   (macOS/Linux: source .venv/bin/activate)
pip install -r requirements.txt
python -m app.ml.train_all           # trains the forecasting and grading models
$env:MONGODB_URI="mongodb+srv://USER:PASSWORD@cluster.mongodb.net/"   # optional
$env:SEED_DEMO="true"
uvicorn app.main:app --reload --reload-dir app
```
Open `http://127.0.0.1:8000/docs`.

## Deploy (GitHub + Render + MongoDB Atlas)
1. **MongoDB Atlas:** create a free M0 cluster, add a database user, allow access from `0.0.0.0/0` (Network Access), copy the connection string and put your user/password in it.
2. **GitHub:** push this folder to a private repository (do not upload `.venv`, `models`, `data`).
3. **Render:** New > Web Service > select the repository.
   - Build command: `pip install -r requirements.txt && python -m app.ml.train_all`
   - Start command: `uvicorn app.main:app --host 0.0.0.0 --port $PORT`
   - Instance type: Free, region: Singapore
   - Environment variables: `MONGODB_URI`, `JWT_SECRET`, `PYTHON_VERSION=3.12.3`, `SEED_DEMO=false`, `ENVIRONMENT=production`, `ALLOW_SYNTHETIC_DATA=false`
4. Open `<URL>/health` - it must show `"database": "mongodb"`.

The free Render plan sleeps after 15 minutes of inactivity; the first request afterwards takes 30-50 seconds.

## Test the whole backend with one command
```
python scripts/live_check.py https://<your-app>.onrender.com      # deployed
python scripts/live_check.py http://127.0.0.1:8000                # local
```
It runs about 70 checks (login and roles, decision engine in both languages, forecast, alerts, negotiation, assistant,
photo grading, the full order flow with pooling, delivery, dispute and payment, dashboards) and prints PASS/FAIL with a
hint for every failure. It needs the demo accounts (`SEED_DEMO=true`). Unit tests: `python tests/test_core.py`.

## Demo accounts (when `SEED_DEMO=true`; password for all: `demo1234`)
| Role | Phone |
|---|---|
| Farmer | `01700000001` (also `01700000011`, `01700000012`) |
| Buyer | `01700000002` (also `01700000021`) |
| Admin | `01700000003` |

## Real Price Forecasting Dataset & ML Pipeline (AgriPriceBD)

### Dataset Source & Selection Rationale
- **Source**: **AgriPriceBD** — Daily Bangladesh agricultural wholesale and retail price archive (`data/raw/*.csv`).
- **Coverage**: **8,895 daily observations** across **5 Bangladesh crops** (`chili` / Green Chilli, `chickpea`, `cucumber`, `garlic`, `sweet_pumpkin`), spanning **1,779 consecutive days** (`2020-07-22` to `2025-06-04`) with zero calendar gaps.
- **Geographic Scope**: `National` (`Bangladesh (National Aggregate)`). Individual city/district markets (`Dhaka`, `Chattogram`, `Rajshahi`, `Bogura`, `Khulna`) are **not** present in AgriPriceBD and are never fabricated from national prices.
- **Legacy Crops**: `tomato`, `potato`, `onion`, `brinjal`, `cabbage`, and `rice` are preserved in the API contract; without ingested real prices in MongoDB (`POST /prices`), they return `503 no_real_price_data` unless `ALLOW_SYNTHETIC_DATA=true` is explicitly set for dev/tests.

### Preprocessing Pipeline (`app/ml/preprocess.py`)
1. Standardizes column names, dates (`YYYY-MM-DD`), units (`kg`, `KG`, `Kg` -> `kg`), and product spellings (`Green Chili` / `Green Chilli` -> `chili`).
2. Reclassifies 1 mislabeled `pcs` entry in `chili` (`2022-07-20`, 90–120 BDT) after verifying kg price continuity.
3. Swaps inverted `min > max` bounds (wholesale: 3 `chickpea`, 14 `cucumber`, 13 `chili`; retail: 8 `chili`).
4. Sets 4 invalid `0.0` retail rows in `chili` (`2024-01-22`..`29`) to `NaN` rather than fabricating retail prices.
5. Clears 3 extreme 10x `wholesale_max` data-entry typos (`650.0` vs `min=50.0` / `retail_max=73.0` on `2021-01-21`..`23` in `chili`), while preserving all valid seasonal price spikes.
6. Computes wholesale midpoint `(wholesale_min + wholesale_max) / 2` as `price` at `market="National"`, saving `data/agriprice_bd_clean.csv`, `data/dam_prices.csv`, and `models/preprocessing_report.json`.

### Model Architecture & Chronological Evaluation (`app/ml/forecaster.py`)
- **Targets**: Separate 7-day and 14-day log-ratio targets $\log(P_{t+h} / P_t)$ using causal lags (`1, 3, 7, 14`), rolling mean/std ratios (`7d, 14d, 30d`), cyclical day-of-year harmonics, and one-hot crop/market features (`MIN_HISTORY = 31` days).
- **Splitting Protocol**: Strict chronological 70% Train / 15% Validation / 15% Test split with `h`-day embargo gaps + 3-fold expanding-window CV.
- **Models Compared**: `naive_persistence`, `ridge`, `random_forest`, and `hist_gradient_boosting` (selected by lowest Validation RMSE).
- **Uncertainty Ranges**: Empirical out-of-sample conformal residual quantiles (`q10`, `q90`) computed from Validation errors.
- **Held-Out Test Results (`2024-09-03` to `2025-05-21`, n=1,305 per horizon)**:
  - **7-Day Horizon** (selected: `ridge`): MAE **8.52 BDT/kg**, RMSE **18.77 BDT/kg** (vs Naive RMSE 19.51), MAPE **11.84%**.
  - **14-Day Horizon** (selected: `ridge`): MAE **10.94 BDT/kg**, RMSE **20.56 BDT/kg** (vs Naive RMSE 21.22), MAPE **16.23%**.
  - Per-crop 7d/14d test MAPE: `chickpea` (2.24% / 2.87%), `sweet_pumpkin` (8.11% / 14.27%), `garlic` (8.42% / 12.89%), `cucumber` (18.23% / 26.07%), `chili` (22.20% / 25.04%).

### Reproducibility & EDA
```powershell
python -m app.ml.preprocess   # clean raw CSVs -> data/agriprice_bd_clean.csv & data/dam_prices.csv
python -m app.ml.eda          # generate charts & dataset_analysis_report.md in visualizations/
python -m app.ml.train_all    # full pipeline: preprocess + EDA + benchmark + save models + train grader
pytest -v                     # run full backend test suite (63 tests)
```

## Remaining Limitations
- **Photo grader** (`app/ml/grader.py`) is still trained on **synthetic data**; real-world grading accuracy cannot be claimed until retrained on labelled Bangladesh crop images in `data/images/A|B|C/*.jpg`.
- **Geographic granularity**: AgriPriceBD prices are national aggregates (`market="National"`); city-level forecasting requires market-specific DAM ingestion via `POST /prices`.
- **Legacy crops** (`tomato`, `potato`, `onion`, `brinjal`, `cabbage`, `rice`) lack real historical observations in the provided dataset.
- **Spoilage rates** (`SPOILAGE_PER_DAY`) are unvalidated heuristic baseline assumptions editable by farmers in `POST /decision/net-profit`.
- Payments are **simulated**; real bKash/Nagad escrow needs merchant access.
- Predicted demand needs at least 8 weeks of completed orders, otherwise it reports `insufficient_data`.
- SMS/IVR and route optimization are not implemented.

## Project layout
```
app/
  main.py          API routes, auth, permissions, language middleware
  i18n.py          Bangla/English message catalog
  db.py            MongoDB layer (in-memory fallback)
  seed.py          demo accounts and sample data
  engine/          decision engine, matching, pooling, dispute, reliability, alerts, negotiation, assistant, loss, demand
  ml/              price forecaster and photo grader (training + inference)
croplink-web/      React + Vite 3D cinematic landing page (Three.js + GSAP + auth)
croplink-mobile/   Expo / React Native mobile application for farmers and buyers
clients/           Flutter and React API client SDKs
docs/              API guide and open questions documentation
scripts/           live_check.py (end-to-end verification) and seed scripts
tests/             comprehensive pytest test suite (53 tests)
```

## Run the 3D Web Landing Page
```bash
cd croplink-web
npm install
npm run dev        # Starts Vite dev server at http://localhost:5173
npm run build      # Produces optimized production bundle in dist/
```

## Run the Mobile App
```bash
cd croplink-mobile
npm install
npx expo start     # Starts Expo development server for iOS / Android / Web
```
