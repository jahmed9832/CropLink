# CropLink — AI Fair-Market & IoT Cold-Chain Platform

**CropLink** is an end-to-end agricultural intelligence and fair-market access platform built for smallholder farmers, cooperatives, and wholesale buyers in Bangladesh. It combines **real-data price forecasting**, **AI photo grading**, **net-profit sell-vs-wait decision modeling**, **cooperative supply pooling**, **bilingual Bengali/English voice & chat assistance**, **BulkSMSBD OTP account recovery**, and an **ESP32 IoT cold-chain storage sensor** synced in real time with the mobile app.

---

## Live Deployments

- **Web Platform (Landing + Interactive Hardware Simulator + Live Dashboard):** https://crop-link-sigma.vercel.app/
- **Live Technical Whitepaper & Evaluation Module (`/docs`):** https://crop-link-sigma.vercel.app/docs
- **Cloud Backend API & Swagger Docs:** https://agrisphere-backend-vb4o.onrender.com/docs
- **MCP Server (JSON-RPC 2.0):** `POST https://agrisphere-backend-vb4o.onrender.com/mcp` ([Catalog](https://agrisphere-backend-vb4o.onrender.com/mcp))
- **Health Endpoint:** https://agrisphere-backend-vb4o.onrender.com/health
- **Android APK (Always Latest Direct Install):** [Download Latest CropLink APK](https://github.com/jahmed9832/CropLink/releases/latest/download/CropLink-latest.apk) ([All Releases](https://github.com/jahmed9832/CropLink/releases/latest))

---

## System Architecture

```mermaid
flowchart TB
    subgraph Edge["IoT Cold-Chain Edge Node (ESP32)"]
        SENS["DHT11 (Temp/Humidity) + MQ135 (NH3 Gas)"]
        CTRL["128x64 OLED + 3 Tactile Buttons + LEDs/Buzzer"]
        SENS --> CTRL
    end

    subgraph Clients["User Channels"]
        MOB["CropLink Mobile App (Expo React Native v2.0.0)"]
        WEB["CropLink Web & Hardware Simulator (React + Vite on Vercel)"]
    end

    subgraph Backend["FastAPI Cloud Backend (Render)"]
        API["REST API + Security Guardrails (JWT HS256 / Rate Limiter / Prompt Filter)"]
        MCP["MCP Server (POST /mcp JSON-RPC 2.0: 4 Tools + KB Resource)"]
        WSHUB["Real-Time WebSocket Hub (/ws/device & /ws/app)"]
        ML["AI, RAG & Decision Engines\n- Ridge Price Forecaster (AgriPriceBD)\n- Gemini Vision LLM + Local CropGrader\n- Hybrid RAG (BM25-TFIDF + Bilingual Boost)\n- Net-Profit & Spoilage Loss Engine"]
        API --> ML
        MCP --> ML
    end

    subgraph DataExt["Persistence & External Services"]
        DB[("MongoDB Atlas\nUsers, Lots, Orders, Telemetry, OTP")]
        EXT["External APIs\n- Gemini 2.5 Flash\n- BulkSMSBD OTP\n- Open-Meteo / MET Norway / OWM"]
    end

    Edge -- "WSS /ws/device (<1s sync)\n+ HTTP POST /api/v1/ingest" --> WSHUB
    MOB -- "HTTPS REST + WSS /ws/app\n(Render + Vercel Edge Failover)" --> API
    MOB -- "WSS /ws/app" --> WSHUB
    WEB -- "Same-Origin /api Proxy" --> API
    API --> DB
    WSHUB --> DB
    ML --> EXT
```

### Architecture Highlights
- **Single-Hub Real-Time Sync:** Both REST endpoints and the `/ws/device` + `/ws/app` WebSocket hub run on the same FastAPI service, giving sub-second bi-directional sync between the ESP32 unit and the mobile app.
- **Zero-Cold-Start Edge Failover:** `croplink-web` routes via Vercel same-origin `/api/*` rewrites, while `croplink-mobile` automatically fails over between Render and the Vercel edge proxy.
- **Honest AI + Grounded Math:** Deterministic pricing, spoilage, and net-profit math never rely on hallucinated LLM numbers; Vision LLM calls include SHA-256 caching, strict JSON schemas, and local `CropGrader` fallback.

---

## Key Highlights for Judges

| Pillar | What CropLink Delivers | Verified Evidence |
|---|---|---|
| **Real-Data Price Forecasting** | 7-day & 14-day wholesale price forecasts with `Q10`–`Q90` uncertainty bands | Trained on **AgriPriceBD** (`8,895` rows, `2020-07-22` to `2025-06-04`; 7d Ridge `MAE 8.52 BDT`, `MAPE 11.84%`) |
| **AI Photo Grading + QR Passport** | Instant produce grade (`A`/`B`/`C`), defect notes & tamper-evident SHA-256 QR passport | **Gemini Vision LLM** (`gemini-2.5-flash`) + local **`CropGrader`** fallback (`tomato`, `potato`, `brinjal`); rejects non-produce |
| **Net-Profit Decision Engine** | Compares *Sell Now* vs *Hold 7 Days* vs *Buyer Offers* net of transport, storage & spoilage | `POST /decision/net-profit` with temperature-adjusted spoilage modeling |
| **IoT Cold-Chain Monitoring** | Live storage temperature, humidity, `NH3` gas, remaining fresh hours & sudden-spike alerts | ESP32 (`DHT11` + `MQ135` + OLED + 3 buttons) over `WSS /ws/device` + interactive web simulator |
| **Cooperative Pooling & Escrow** | Combines smallholder lots to meet bulk buyer demand with delivery evidence & dispute resolution | Full order lifecycle: `pool/plan` → `orders` → `delivery` → `payment` / `dispute/resolve` |
| **Bilingual Voice & SMS OTP** | Bengali, Banglish & English assistant with TTS/mic + real SMS OTP password recovery | **BulkSMSBD** 6-digit hashed OTP (`PBKDF2`/`HMAC`), 60s cooldown, 5-attempt lockout |
| **MCP Server & Hybrid RAG** | JSON-RPC 2.0 MCP server (`croplink-mcp`) + BM25-TFIDF Hybrid RAG with citations | `POST /mcp` (4 live tools), `app/engine/rag.py` (10 chunks), `GET /evals/summary` |
| **Security & Test Rigor** | HS256 JWT enforcement, `PBKDF2-SHA256` (200k), prompt-injection filter, `MAX_IMAGE_PIXELS` guard | `96 passed, 3 skipped` (`pytest`), live `/health`, `/evals/summary` & Web `/docs` |

---

## Core Features

### 1. Mobile App (`croplink-mobile`) & Web Dashboard (`croplink-web`)
- **1.5s Branded Splash + Auto Routing:** Opens with the CropLink logo and routes directly to Dashboard (if logged in) or Login, with automatic Render + Vercel edge failover.
- **Net-Profit Decision Engine (`POST /decision/net-profit`):** Compares *Sell Now* vs *Hold 7 Days* vs *Buyer Offers* using transport, storage, handling, and temperature-adjusted spoilage loss.
- **Real-Data Market Forecasting (`GET /forecast`, `GET /prices/today`):** Trained on **AgriPriceBD** (`8,895` daily wholesale rows across `2020-07-22` to `2025-06-04` for `chickpea`, `chili`, `cucumber`, `garlic`, and `sweet_pumpkin` under `National` market).
- **AI Photo Grading & QR Batch Passport (`POST /grade`, `POST /batches/from-photo`):** Uses **Gemini Vision (`vision_llm`)** for multi-crop grading with automatic fallback to the local **`CropGrader`** (`tomato`, `potato`, `brinjal`) and generates SHA-256 tamper-evident QR batch passports.
- **Cooperative Supply Pooling & Simulated Escrow:** Aggregates multiple smallholder harvest lots to fulfill bulk wholesale demands, with delivery evidence reports and admin dispute resolution.
- **Bilingual AI, Hybrid RAG & Voice Assistant (`POST /assistant/chat`):** Understands **Bengali, Banglish, and English**, blocks prompt-injection attempts, routes price/decision queries through grounded ML/math engines, retrieves domain citations via **BM25-TFIDF Hybrid RAG** (`app/engine/rag.py`), uses Gemini for advisory, and supports Text-to-Speech (mobile & web) + Voice Mic input (web).
- **Model Context Protocol Server (`GET/POST /mcp`):** Exposes `get_crop_forecast`, `calculate_net_profit`, `get_cold_chain_status`, and `get_weather_advisory` over JSON-RPC 2.0, testable interactively on the live [Web /docs Module](https://crop-link-sigma.vercel.app/docs).
- **BulkSMSBD SMS OTP Recovery (`POST /auth/forgot-password`, `/auth/reset-password`, `/auth/change-password`):** Sends 6-digit hashed OTPs with 60s cooldown, 5-minute TTL, and brute-force rate limiting.

### 2. IoT Cold-Chain Hardware (`hardware/CropLink_Sensor/`)

| Edge Node Breadboard Prototype | Field-Ready Enclosed Unit |
|---|---|
| ![CropLink Edge Node Breadboard](hardware/images/hardware-breadboard.jpg) | ![CropLink Field-Ready Enclosure](hardware/images/hardware-enclosure.jpg) |

#### How the Hardware Works with CropLink
1. **Sensors & Local Display (`hardware/CropLink_Sensor/CropLink_Sensor.ino`):**
   - **DHT11 (`GPIO 4`):** Reads storage temperature (°C) and relative humidity (%).
   - **MQ135 (`GPIO 34`):** Measures gas resistance ratio & estimated `NH3` ppm to detect early spoilage/off-gassing.
   - **128×64 OLED (`I2C SDA 21 / SCL 22`) + LEDs (`17/18/19`) + Buzzer (`23`):** Displays live temp, humidity, crop preset, remaining freshness hours, and local warning/critical alarms.
2. **Physical 3-Button Controls (Unchanged on Device):**
   - **`BTN1 (GPIO 25)`:** Short press = Switch OLED page / Dismiss alert · Long press = Open Crop Preset Menu (`VEG`, `FRUIT`, `MILK`, `GRAIN`).
   - **`BTN2 (GPIO 26)`:** Short press = Mute / Unmute buzzer · Long press = Calibrate Temp & Gas baseline.
   - **`BTN3 (GPIO 27)`:** Short press = Display ON / OFF · Long press = Reset peak readings.
3. **Real-Time Cloud Sync & Mobile App (`Device` Tab):**
   - The ESP32 connects to `wss://agrisphere-backend-vb4o.onrender.com/ws/device?id=<device_id>&key=<device_key>` (with automatic HTTP fallback to `POST /api/v1/ingest`).
   - Whenever you **calibrate** or **change the crop** (`VEG`, `FRUIT`, `MILK`, `GRAIN`) on either the physical device or the **CropLink Mobile App**, both stay synced in real time (`< 1s` over WebSocket).
   - The app displays **how long the stored crop will stay fresh at the current temperature** (`Q10` + humidity model) and pops up an alert notification whenever a **sudden gas, temperature, or humidity spike** occurs (`alert.notify == true`).
4. **Interactive Landing Page Simulator:** Judges can test the 4 crop presets, temperature/humidity sliders, calibration, and sudden gas-spike alerts directly in the **Hardware** section of the website.

---

## API Overview

| Area | Endpoints |
|---|---|
| System & Health | `GET/HEAD /`, `GET/HEAD /health`, `GET /meta`, `GET /weather`, `GET /evals/summary` |
| MCP Server | `GET /mcp` (tool/resource catalog), `POST /mcp` (JSON-RPC 2.0: `initialize`, `tools/list`, `tools/call`, `resources/list`, `resources/read`) |
| Auth & SMS OTP | `POST /auth/register`, `POST /auth/login`, `GET/PUT /auth/me`, `POST /auth/forgot-password`, `POST /auth/reset-password`, `POST /auth/change-password` |
| Forecast & Decision | `GET /forecast`, `GET /prices/today`, `GET /prices/history`, `POST /decision/net-profit`, `POST /loss/assess` |
| Grading & Passports | `POST /grade`, `POST /grade-json`, `POST /batches`, `POST /batches/from-photo`, `GET /batches/{id}/passport` |
| Marketplace & Escrow | `POST /lots`, `POST /demands`, `GET /lots/{id}/offers`, `POST /pool/plan`, `POST /orders`, `POST /orders/{id}/delivery`, `POST /orders/{id}/payment`, `POST /orders/{id}/dispute/resolve` |
| Assistant & Alerts | `POST /assistant/chat`, `POST /negotiation/counter-offer`, `GET /demand-radar`, `GET /alerts/price`, `POST /alerts/watch` |
| IoT Hardware & WS | `POST /api/v1/ingest`, `POST /api/v1/devices/{id}/commands/{cid}/ack`, `WS /ws/device`, `WS /ws/app`, `GET /hardware/devices`, `GET /hardware/devices/{id}/report`, `POST /hardware/devices/{id}/command` |

---

## Environment Variables

| Variable | Required | Purpose |
|---|---|---|
| `MONGODB_URI` | Yes (prod) | MongoDB Atlas connection string (falls back to in-memory DB in local tests) |
| `JWT_SECRET` | Yes (prod) | ≥32-char secret for HS256 JWTs and HMAC OTP hashing |
| `ENVIRONMENT` | Yes | `production` or `development` |
| `AUTH_REQUIRED` | Yes | `true` in production |
| `GEMINI_API_KEY` | Recommended | Enables Gemini AI chat + Vision LLM multi-crop photo grading |
| `GEMINI_MODEL` | No | Default: `gemini-2.5-flash` |
| `BULKSMSBD_API_KEY` | For OTP | BulkSMSBD API key for SMS password reset |
| `BULKSMSBD_SENDER_ID` | For OTP | Approved BulkSMSBD Sender ID |
| `OPENWEATHER_API_KEY` | Optional | Primary weather source (auto-falls back to Open-Meteo & MET Norway with zero key) |
| `DEVICE_API_KEY` | Optional | Custom ESP32 `X-Device-Key` (default accepted keys: `croplink_V1.0`, `agriguard_V1.0`) |
| `SEED_DEMO` / `ALLOW_DEMO_SEED` | Demo only | Seeds demo farmer (`01700000001`), buyer (`01700000002`), and admin (`01700000003`) |

---

## Run & Test Locally

### Backend
```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
python -m pytest -v
uvicorn app.main:app --reload --reload-dir app
```

### Website (`croplink-web`)
```powershell
cd croplink-web
npm install
npm run dev      # or: npm run build
```

### Mobile App (`croplink-mobile`)
```powershell
cd croplink-mobile
npm install
npx expo start
```
