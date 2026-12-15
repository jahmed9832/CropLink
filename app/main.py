"""AgriSphere FairMarket - single backend (FastAPI + MongoDB). Main engine: /decision/net-profit"""
import asyncio
import base64
import hashlib
import hmac
import io
import json
import re
import time
from contextlib import asynccontextmanager
from collections import Counter
from datetime import date, timedelta
from typing import Any, Dict, List, Literal, Optional

from fastapi import APIRouter, Depends, FastAPI, File, Form, Header, HTTPException, Query, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, Field, field_validator, model_validator

from . import auth, evals as evalmod, hardware as hw, i18n, mcp_server, seed, sms, weather
from .config import settings
from .db import make_db, new_id, now_iso
from .i18n import t
from .engine import assistant as asst
from .engine import dispute as disp
from .engine import loss as lossmod
from .engine import alerts as alertmod
from .engine import demand as demandmod
from .engine import matching, negotiation, netprofit, pooling, rag, reliability
from .engine.constants import CROPS, GRADE_FACTOR, GRADE_RANK, MARKETS, NATIONAL_MARKET, REAL_DATA_CROPS, coords, haversine_km, dhaka_today
from .ml import vision_llm
from .ml.forecaster import MIN_HISTORY, Forecaster
from .ml.grader import Grader, ImageDecodeError
from .ml.preprocess import GEOGRAPHIC_SCOPE
from .ml.train_all import ensure_models


STATE: Dict[str, Any] = {}


@asynccontextmanager
async def lifespan(app: FastAPI):
    env = getattr(settings, "ENVIRONMENT", "development")
    if env != "development":
        secret = settings.JWT_SECRET or ""
        if secret in ("dev-only-change-me", "change-me-long-random") or len(secret) < 32:
            raise RuntimeError(f"JWT_SECRET is insecure in {env} environment: must be at least 32 characters and not default")
        if not settings.AUTH_REQUIRED:
            raise RuntimeError(f"AUTH_REQUIRED=false is only allowed in development environment")
    if env == "production" and not settings.MONGODB_URI:
        raise RuntimeError("MONGODB_URI cannot be empty in production environment")

    ensure_models()  # model file na thakle train kore ney
    STATE["forecaster"] = Forecaster()
    STATE["grader"] = Grader()
    STATE["db"] = make_db()
    await STATE["db"].setup()
    await bootstrap_admin()
    if settings.SEED_DEMO:
        STATE["seed"] = await seed.seed_demo(STATE["db"])
    try:
        yield
    finally:
        if "db" in STATE and hasattr(STATE["db"], "close"):
            await STATE["db"].close()


app = FastAPI(title="AgriSphere FairMarket API", version="1.0.0", lifespan=lifespan,
              description="Net-profit decision engine + price forecast + photo grading + matching + pooling + dispute evidence")
app.add_middleware(CORSMiddleware, allow_origins=settings.ALLOWED_ORIGINS, allow_methods=["*"], allow_headers=["*"])


@app.middleware("http")
async def language_middleware(request, call_next):
    """Response language: Accept-Language: bn|en header or ?lang=bn|en (default bn)."""
    token = i18n.LANG.set(i18n.detect(request.query_params.get("lang"), request.headers.get("accept-language")))
    try:
        return await call_next(request)
    finally:
        i18n.LANG.reset(token)


@app.middleware("http")
async def security_headers_middleware(request, call_next):
    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
    response.headers.setdefault("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
    return response


@app.middleware("http")
async def failure_logging_middleware(request, call_next):
    import logging
    logger = logging.getLogger("croplink.http")
    response = await call_next(request)
    if response.status_code >= 400:
        logger.info("Request failed: %s %s -> HTTP %s", request.method, request.url.path, response.status_code)
    return response


@app.exception_handler(ValueError)
async def value_error_handler(request, exc):
    import logging
    logging.getLogger("croplink.error").info("ValueError: %s", exc)
    return JSONResponse(status_code=422, content={"detail": str(exc) if str(exc) else "Invalid value"})


bearer = HTTPBearer(auto_error=False)


async def check_key(x_api_key: Optional[str] = Header(default=None),
                    cred: Optional[HTTPAuthorizationCredentials] = Depends(bearer)):
    if settings.API_KEY:
        if not x_api_key or not hmac.compare_digest(x_api_key, settings.API_KEY):
            raise HTTPException(401, t("err.apikey"))
    if settings.AUTH_REQUIRED:
        payload = auth.decode_token(cred.credentials) if cred else None
        if not payload:
            raise HTTPException(401, t("err.login"))
        return payload
    return None


async def user_dep(cred: Optional[HTTPAuthorizationCredentials] = Depends(bearer)):
    """Token payload ({sub, role}) of the logged-in user, or None."""
    return auth.decode_token(cred.credentials) if cred else None


def forbid(key="err.forbid", **kw):
    raise HTTPException(403, t(key, **kw))


def _check_auth_caller(u):
    if u is None:
        if settings.AUTH_REQUIRED:
            raise HTTPException(401, t("err.login"))
        if getattr(settings, "ENVIRONMENT", "development") != "development":
            raise HTTPException(401, t("err.login"))
        return None
    return u


def require_owner(u, owner_id):
    u = _check_auth_caller(u)
    if u is None:
        return
    if u.get("role") != "admin" and u.get("sub") != owner_id:
        forbid("err.owner")


def require_role(u, *roles):
    u = _check_auth_caller(u)
    if u is None:
        return
    if u.get("role") not in roles:
        forbid("err.role", roles="/".join(roles))


def require_party(u, buyer_id, farmer_ids):
    u = _check_auth_caller(u)
    if u is None:
        return
    if u.get("role") != "admin" and u.get("sub") != buyer_id and u.get("sub") not in farmer_ids:
        forbid("err.party")



def localize_order(o):
    """Order-er saved evidence report request-er bhashay."""
    if o and o.get("evidence_report"):
        o = {**o, "evidence_report": disp.render(o["evidence_report"])}
    return o


def order_parties(order):
    return order["buyer_id"], [a["farmer_id"] for a in order.get("allocations", [])]


async def bootstrap_admin():
    admin_phone = auth.normalize_phone(settings.ADMIN_PHONE) if settings.ADMIN_PHONE else None
    if admin_phone and settings.ADMIN_PASSWORD and not await db().list("users", {"phone": admin_phone}, 1):
        pwd_hash = await asyncio.to_thread(auth.hash_password, settings.ADMIN_PASSWORD)
        await db().insert("users", {"id": new_id("admin"), "phone": admin_phone, "role": "admin",
                                    "password_hash": pwd_hash, "created_at": now_iso()})


async def lang_param(lang: Optional[str] = Query(default=None, description="Response language: bn or en (the Accept-Language header also works)")):
    """Sirf Swagger-e `lang` field dekhanor jonno; asol bhasha middleware thik kore."""
    return lang


api = APIRouter(dependencies=[Depends(check_key), Depends(lang_param)])
public = APIRouter(prefix="/auth", tags=["auth"], dependencies=[Depends(lang_param)])


def db():
    return STATE["db"]


def need(doc, what):
    if not doc:
        raise HTTPException(404, t("err.notfound", what=what))
    return doc


# ---------------------------------------------------------------- schemas
def _clean_grade(v):
    if v is None:
        return v
    if isinstance(v, str):
        v = v.strip().upper()
    return v


def _validate_iso_date(v):
    if v is None:
        return v
    try:
        date.fromisoformat(str(v)[:10])
        return v
    except Exception:
        raise ValueError(f"Invalid ISO date: '{v}'. Expected YYYY-MM-DD")


class Location(BaseModel):
    district: Optional[str] = None
    lat: Optional[float] = Field(default=None, ge=-90.0, le=90.0)
    lon: Optional[float] = Field(default=None, ge=-180.0, le=180.0)

    def as_loc(self):
        if self.lat is not None and self.lon is not None:
            return {"lat": self.lat, "lon": self.lon}
        return self.district or "Dhaka"


class ProfileIn(BaseModel):
    name: str
    phone: Optional[str] = None
    org_type: Optional[str] = Field(default=None, description="buyer: wholesaler/retailer/hotel/exporter/aggregator")
    location: Location = Location()
    language: str = "bn"


class PricePoint(BaseModel):
    date: str
    price: float = Field(gt=0)

    @field_validator("date", mode="before")
    def val_date(cls, v):
        return _validate_iso_date(v)


class PriceIngest(BaseModel):
    crop: str
    market: str
    prices: List[PricePoint]


class LotIn(BaseModel):
    farmer_id: str
    crop: str
    quantity_kg: float = Field(gt=0)
    grade: Literal["A", "B", "C"] = "B"
    location: Location
    harvest_date: str = Field(default_factory=lambda: dhaka_today().isoformat())
    batch_id: Optional[str] = None

    @field_validator("grade", mode="before")
    def val_grade(cls, v):
        return _clean_grade(v)

    @field_validator("harvest_date", mode="before")
    def val_harvest_date(cls, v):
        return _validate_iso_date(v)


class DemandIn(BaseModel):
    buyer_id: str
    crop: str
    quantity_kg: float = Field(gt=0)
    min_quantity_kg: Optional[float] = None
    min_grade: Literal["A", "B", "C"] = "C"
    price_per_kg: float = Field(gt=0)
    location: Location
    max_distance_km: float = Field(default=300.0, ge=0)
    needed_by: Optional[str] = None
    buyer_pickup: bool = False

    @field_validator("min_grade", mode="before")
    def val_grade(cls, v):
        return _clean_grade(v)

    @field_validator("needed_by", mode="before")
    def val_needed_by(cls, v):
        return _validate_iso_date(v)

    @model_validator(mode="after")
    def val_min_qty(self):
        if self.min_quantity_kg is not None:
            if self.min_quantity_kg < 0 or self.min_quantity_kg > self.quantity_kg:
                raise ValueError("min_quantity_kg must be between 0 and quantity_kg")
        return self


class BatchIn(BaseModel):
    farmer_id: str
    crop: str
    quantity_kg: float = Field(gt=0)
    location: Location
    harvest_date: str = Field(default_factory=lambda: dhaka_today().isoformat())
    grade: Literal["A", "B", "C"]
    grade_confidence: Optional[float] = None
    photo_base64: Optional[str] = Field(default=None, description="small thumbnail (<=400KB, base64)")
    photo_url: Optional[str] = None

    @field_validator("grade", mode="before")
    def val_grade(cls, v):
        return _clean_grade(v)

    @field_validator("harvest_date", mode="before")
    def val_harvest_date(cls, v):
        return _validate_iso_date(v)


class OfferIn(BaseModel):
    buyer_id: Optional[str] = None
    buyer_name: Optional[str] = None
    price_per_kg: float = Field(gt=0)
    distance_km: Optional[float] = Field(default=None, ge=0)
    location: Optional[Any] = None
    min_quantity_kg: Optional[float] = Field(default=None, ge=0)
    reliability: Optional[Dict[str, Any]] = None
    buyer_pickup: Optional[bool] = False


class DecisionIn(BaseModel):
    crop: str
    quantity_kg: float = Field(gt=0)
    grade: Literal["A", "B", "C"] = "B"
    market: str = NATIONAL_MARKET
    farmer_location: Optional[Location] = None
    current_price: Optional[float] = Field(default=None, gt=0, description="If omitted, the latest price from DB/bundled data is used")
    costs: Optional[Dict[str, float]] = Field(default=None, description="transport_per_kg_km, handling_per_kg, storage_per_kg_day, commission_pct, local_market_km")
    temperature_c: Optional[float] = Field(default=None, description="If omitted: weather API (when key is set), otherwise 30C")
    spoilage_per_day: Optional[float] = Field(default=None, ge=0, le=0.5, description="Daily spoilage rate (0.02 = 2%). Use a lower value for cold storage. Defaults to the crop value.")
    lot_id: Optional[str] = Field(default=None, description="If given, open buyer demands matching this lot are included as offers")
    offers: Optional[List[OfferIn]] = None

    @field_validator("grade", mode="before")
    def val_grade(cls, v):
        return _clean_grade(v)

    @field_validator("costs")
    def val_costs(cls, v):
        if v is not None:
            for k, val in v.items():
                if val is not None and val < 0:
                    raise ValueError(f"Cost parameter '{k}' cannot be negative: {val}")
            if v.get("commission_pct", 0) >= 100:
                raise ValueError("commission_pct must be less than 100")
        return v


class PoolIn(BaseModel):
    demand_id: str
    harvest_window_days: int = 4


class AllocationItem(BaseModel):
    lot_id: str
    allocated_kg: float = Field(gt=0)
    farmer_id: Optional[str] = None


class OrderIn(BaseModel):
    demand_id: str
    allocations: List[AllocationItem] = Field(description="[{lot_id, farmer_id, allocated_kg}]")
    agreed_price: float = Field(gt=0)
    batch_ids: List[str] = []


class DeliveryIn(BaseModel):
    observed_grade: Optional[Literal["A", "B", "C"]] = None
    observed_weight_kg: Optional[float] = Field(default=None, gt=0)
    proposed_deduction_pct: float = Field(default=0, ge=0, le=100)
    reason: str = ""

    @field_validator("observed_grade", mode="before")
    def val_observed_grade(cls, v):
        return _clean_grade(v)


class PaymentIn(BaseModel):
    action: str = Field(description="fund | release | refund | cancel")
    on_time: Optional[bool] = None
    cancelled_by: Optional[str] = None


class LossIn(BaseModel):
    crop: str
    hours_since_harvest: float = Field(default=0, ge=0)
    temperature_c: Optional[float] = Field(default=None, ge=-10.0, le=60.0)
    district: Optional[str] = None
    distance_km: float = Field(ge=0)
    hours_to_deadline: Optional[float] = None


class NegotiateIn(BaseModel):
    crop: str
    quantity_kg: float = Field(gt=0)
    grade: Literal["A", "B", "C"] = "B"
    market: str = NATIONAL_MARKET
    offers: Optional[List[OfferIn]] = Field(default=None, description="[{price_per_kg, distance_km, buyer_name?}]")
    lot_id: Optional[str] = None
    costs: Optional[Dict[str, float]] = None
    temperature_c: Optional[float] = None
    spoilage_per_day: Optional[float] = Field(default=None, ge=0, le=0.5)
    production_cost_per_kg: Optional[float] = Field(default=None, ge=0, description="Farmer's own production cost per kg")
    margin_pct: float = Field(default=0, ge=0, le=100, description="Required margin (%) above the best alternative")

    @field_validator("grade", mode="before")
    def val_grade(cls, v):
        return _clean_grade(v)

    @field_validator("costs")
    def val_costs(cls, v):
        if v is not None:
            for k, val in v.items():
                if val is not None and val < 0:
                    raise ValueError(f"Cost parameter '{k}' cannot be negative: {val}")
            if v.get("commission_pct", 0) >= 100:
                raise ValueError("commission_pct must be less than 100")
        return v


class WatchIn(BaseModel):
    farmer_id: str
    crop: str
    market: str = NATIONAL_MARKET
    threshold_pct: float = Field(default=7, ge=1, le=50)


class ChatIn(BaseModel):
    text: Optional[str] = Field(default=None, max_length=1000)
    message: Optional[str] = Field(default=None, max_length=1000)
    market: str = NATIONAL_MARKET
    farmer_id: Optional[str] = None
    quantity_kg: Optional[float] = Field(default=None, gt=0)
    grade: Literal["A", "B", "C"] = "B"
    context: Optional[dict] = None

    @field_validator("grade", mode="before")
    def val_grade(cls, v):
        return _clean_grade(v)



class NoRealPriceDataException(HTTPException):
    def __init__(self, detail="Real price data not available"):
        super().__init__(status_code=503, detail=detail)


@app.exception_handler(NoRealPriceDataException)
async def no_real_price_data_handler(request, exc):
    return JSONResponse(status_code=503, content={"detail": exc.detail, "code": "no_real_price_data"})


async def get_series_meta(crop, market):
    fc_model = STATE.get("forecaster")
    if fc_model is None:
        raise HTTPException(503, "Forecasting model not available")

    doc = await db().get("prices", f"{crop}|{market}")
    series = doc["series"] if doc else []
    if len(series) >= MIN_HISTORY:
        as_of_str = str(series[-1][0])[:10]
        try:
            as_of_date = date.fromisoformat(as_of_str)
            data_age = max(0, (date.today() - as_of_date).days)
        except Exception:
            data_age = 0
        meta = {
            "data_source": "dam_prices",
            "is_synthetic": False,
            "geographic_scope": GEOGRAPHIC_SCOPE if market == NATIONAL_MARKET else f"market_reported:{market}",
            "market": market,
            "as_of": as_of_str,
            "data_age_days": data_age
        }
        return series, meta

    # Real bundled AgriPriceBD series (strictly matched to crop and National market; never mapped to city markets)
    real_series = fc_model.real_series(crop, market) if hasattr(fc_model, "real_series") else None
    if real_series and len(real_series) >= MIN_HISTORY:
        as_of_str = str(real_series[-1][0])[:10]
        try:
            as_of_date = date.fromisoformat(as_of_str)
            data_age = max(0, (date.today() - as_of_date).days)
        except Exception:
            data_age = 0
        meta = {
            "data_source": fc_model.metrics.get("data_source", "AgriPriceBD"),
            "is_synthetic": False,
            "geographic_scope": GEOGRAPHIC_SCOPE,
            "market": market,
            "price_type": "wholesale_midpoint",
            "as_of": as_of_str,
            "data_age_days": data_age,
        }
        return real_series, meta

    # Explicit synthetic fallback ONLY when ALLOW_SYNTHETIC_DATA=true
    if not getattr(settings, "ALLOW_SYNTHETIC_DATA", False):
        if crop in REAL_DATA_CROPS and market != NATIONAL_MARKET:
            raise NoRealPriceDataException(
                f"Real AgriPriceBD data for '{crop}' is available at market='{NATIONAL_MARKET}' (Bangladesh aggregate), "
                f"not city-level market '{market}'."
            )
        raise NoRealPriceDataException(
            f"No real historical price data available for '{crop}' in '{market}' "
            f"(minimum {MIN_HISTORY} daily observations required)."
        )

    series = fc_model.bundled_series(crop, market) or []
    if not series:
        raise NoRealPriceDataException("No price data available")

    as_of_str = str(series[-1][0])[:10]
    try:
        as_of_date = date.fromisoformat(as_of_str)
        data_age = max(0, (date.today() - as_of_date).days)
    except Exception:
        data_age = 0

    meta = {
        "data_source": "synthetic",
        "is_synthetic": True,
        "geographic_scope": "synthetic",
        "market": market,
        "as_of": as_of_str,
        "data_age_days": data_age
    }
    return series, meta


# ---------------------------------------------------------------- helpers
async def get_series(crop, market):
    series, _ = await get_series_meta(crop, market)
    return series


async def buyer_reliability(buyer_id):
    orders = await db().list("orders", {"buyer_id": buyer_id}, 500)
    return reliability.score_buyer(orders)


def check_crop_market(crop, market=None):
    if crop not in CROPS:
        raise HTTPException(422, t("err.crop", list=", ".join(CROPS)))
    if market and market not in MARKETS:
        raise HTTPException(422, t("err.market", list=", ".join(MARKETS)))


async def resolve_temp(temp, location):
    """(temperature, info) - user dile seta; na hole weather API; na hole 30."""
    if temp is not None:
        return temp, {"source": "user_input", "temperature_c": temp, "is_fallback": False}
    w = await weather.get_weather(location)
    if w and not w.get("is_fallback"):
        return w["temperature_c"], w
    return 30.0, {"source": "default_fallback", "is_fallback": True, "temperature_c": 30.0,
                  "note": t("wx.default")}


# ---------------------------------------------------------------- system
@app.api_route("/health", methods=["GET", "HEAD"])
async def health():
    try:
        ok = await db().ping()
        if not ok:
            return JSONResponse(status_code=503, content={"status": "degraded", "database": db().kind, "db_ping": False})
    except Exception:
        return JSONResponse(status_code=503, content={"status": "degraded", "database": db().kind, "db_ping": False})

    fc = STATE.get("forecaster")
    gr = STATE.get("grader")
    fc_metrics = fc.metrics if fc else {}
    gr_metrics = gr.metrics if gr else {}

    return {
        "status": "ok",
        "database": db().kind,
        "db_ping": ok,
        "forecaster": fc_metrics,
        "grader": gr_metrics,
        "vision_grader": vision_llm.status(),
        "sms_otp": sms.status(),
        "crop_grader": {
            "mode": "auto-detect: tomato / potato / brinjal; no grade for anything else",
            "loaded": bool(gr and getattr(gr, "crop_grader", None)),
            "error": getattr(gr, "crop_grader_error", None) if gr else None,
            "crops": ["tomato", "potato", "brinjal"],
            "data_source": (gr.crop_grader.metrics.get("data_source") if gr and getattr(gr, "crop_grader", None) else None),
        },
        "warnings": {
            "forecaster": fc_metrics.get("warning"),
            "grader": gr_metrics.get("warning")
        }
    }



@app.api_route("/", methods=["GET", "HEAD"])
async def root():
    return {"name": "AgriSphere FairMarket API", "status": "running", "docs": "/docs", "health": "/health",
            "languages": list(i18n.SUPPORTED)}


@app.get("/meta")
async def meta(lang: Optional[str] = Query(default=None, description="bn or en")):
    """Ids plus Bangla/English names for dropdowns and labels (no login needed)."""
    return {"crops": CROPS, "markets": MARKETS, "grades": list(GRADE_FACTOR), "languages": list(i18n.SUPPORTED),
            "language": i18n.LANG.get(),
            "names": {"crops": i18n.CROP_NAMES, "markets": i18n.MARKET_NAMES, "grades": i18n.GRADE_NAMES,
                      "statuses": i18n.STATUS_NAMES}}


# ---------------------------------------------------------------- auth (MongoDB users)
class RegisterIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    phone: str = Field(min_length=6, max_length=32)
    password: str = Field(min_length=6, max_length=128)
    role: str = Field(description="farmer | buyer")
    district: Optional[str] = "Dhaka"
    org_type: Optional[str] = None

    @field_validator("name")
    def val_name(cls, v):
        s = v.strip()
        if not s:
            raise ValueError("Name cannot be empty")
        return s


class LoginIn(BaseModel):
    phone: str = Field(min_length=1, max_length=32)
    password: str = Field(min_length=1, max_length=128)


class ForgotPasswordIn(BaseModel):
    phone: str = Field(min_length=6, max_length=32)


class ResetPasswordIn(BaseModel):
    phone: str = Field(min_length=6, max_length=32)
    otp: str = Field(min_length=4, max_length=12)
    new_password: str = Field(min_length=6, max_length=128)


class ChangePasswordIn(BaseModel):
    current_password: str = Field(min_length=1, max_length=128)
    new_password: str = Field(min_length=6, max_length=128)


# In-memory rate limiter for auth (login/register)
# 10 failures within 10 minutes (600s) triggers 429 per IP and per phone
# Note: Multi-instance production deployments require a shared distributed cache (e.g. Redis).
AUTH_FAILURES: Dict[str, List[float]] = {}
AUTH_RATE_LIMIT_WINDOW = 600
AUTH_MAX_FAILURES = 10


def _check_auth_rate_limit(keys: List[str]):
    now = time.time()
    for k in keys:
        failures = [t for t in AUTH_FAILURES.get(k, []) if now - t < AUTH_RATE_LIMIT_WINDOW]
        AUTH_FAILURES[k] = failures
        if len(failures) >= AUTH_MAX_FAILURES:
            raise HTTPException(429, "Too many failed attempts. Please try again later.")


def _record_auth_failure(keys: List[str]):
    now = time.time()
    if len(AUTH_FAILURES) > 2000:
        expired = [k for k, ts in AUTH_FAILURES.items() if not any(now - t < AUTH_RATE_LIMIT_WINDOW for t in ts)]
        for k in expired:
            AUTH_FAILURES.pop(k, None)
    for k in keys:
        failures = [t for t in AUTH_FAILURES.setdefault(k, []) if now - t < AUTH_RATE_LIMIT_WINDOW]
        failures.append(now)
        AUTH_FAILURES[k] = failures


def _clear_auth_failure(keys: List[str]):
    for k in keys:
        AUTH_FAILURES.pop(k, None)


@public.post("/register")
async def register(r: RegisterIn, request: Request):
    phone = auth.normalize_phone(r.phone)
    client_ip = request.client.host if request.client else "unknown"
    rate_keys = [f"ip:{client_ip}", f"phone:{phone}"]
    _check_auth_rate_limit(rate_keys)

    if len(phone) < 6:
        _record_auth_failure(rate_keys)
        raise HTTPException(422, "Phone number must be at least 6 digits")

    if r.role not in ("farmer", "buyer"):
        _record_auth_failure(rate_keys)
        raise HTTPException(422, t("err.role_value"))

    uid = new_id(r.role)
    pwd_hash = await asyncio.to_thread(auth.hash_password, r.password)
    user_doc = {
        "id": uid,
        "phone": phone,
        "role": r.role,
        "password_hash": pwd_hash,
        "created_at": now_iso()
    }

    # Insert user record FIRST to catch duplicate-key error
    try:
        await db().insert("users", user_doc)
    except Exception:
        _record_auth_failure(rate_keys)
        raise HTTPException(409, t("err.phone_exists"))

    coll = "farmers" if r.role == "farmer" else "buyers"
    profile = {
        "id": uid,
        "name": r.name,
        "phone": phone,
        "org_type": r.org_type,
        "location": r.district or "Dhaka",
        "language": "bn",
        "created_at": now_iso()
    }
    try:
        await db().insert(coll, profile)
    except Exception:
        # Roll back user record on profile insert failure
        await db().delete("users", uid)
        _record_auth_failure(rate_keys)
        raise

    _clear_auth_failure(rate_keys)
    return {
        "token": auth.create_token(uid, r.role),
        "user_id": uid,
        "role": r.role,
        "profile": profile
    }


@public.post("/login")
async def login(l: LoginIn, request: Request):
    phone = auth.normalize_phone(l.phone)
    client_ip = request.client.host if request.client else "unknown"
    rate_keys = [f"ip:{client_ip}", f"phone:{phone}"]
    _check_auth_rate_limit(rate_keys)

    users = await db().list("users", {"phone": phone}, 1)
    if not users:
        _record_auth_failure(rate_keys)
        raise HTTPException(401, t("err.login_bad"))

    u = users[0]
    valid = await asyncio.to_thread(auth.verify_password, l.password, u["password_hash"])
    if not valid:
        _record_auth_failure(rate_keys)
        raise HTTPException(401, t("err.login_bad"))

    _clear_auth_failure(rate_keys)
    return {"token": auth.create_token(u["id"], u["role"]), "user_id": u["id"], "role": u["role"]}


OTP_COOLDOWN_SECONDS = 60
OTP_MAX_ATTEMPTS = 5


@public.post("/forgot-password")
async def forgot_password(body: ForgotPasswordIn, request: Request):
    phone = auth.normalize_phone(body.phone)
    client_ip = request.client.host if request.client else "unknown"
    rate_keys = [f"ip:{client_ip}", f"otp:{phone}"]
    _check_auth_rate_limit(rate_keys)

    if len(phone) < 6:
        _record_auth_failure(rate_keys)
        raise HTTPException(422, "Phone number must be at least 6 digits")

    if not sms.enabled():
        raise HTTPException(503, t("otp.sms_unconfigured"))

    users = await db().list("users", {"phone": phone}, 1)
    if not users:
        _record_auth_failure(rate_keys)
        raise HTTPException(404, t("otp.account_not_found"))

    now_ts = time.time()
    existing = await db().list("password_resets", {"phone": phone}, 10)
    for rec in existing:
        elapsed = now_ts - float(rec.get("last_sent_ts", 0))
        if elapsed < OTP_COOLDOWN_SECONDS:
            wait_sec = max(1, int(OTP_COOLDOWN_SECONDS - elapsed))
            raise HTTPException(429, t("otp.cooldown", sec=wait_sec))

    otp = sms.generate_otp()
    ttl = max(60, int(settings.OTP_TTL_SECONDS))
    sms_text = f"Your CropLink password reset OTP is {otp}. Valid for {max(1, ttl // 60)} minutes. Do not share."
    try:
        await asyncio.to_thread(sms.send_sms, phone, sms_text)
    except sms.SmsConfigError:
        raise HTTPException(503, t("otp.sms_unconfigured"))
    except sms.SmsDeliveryError as exc:
        raise HTTPException(502, t("otp.send_failed", reason=str(exc)))

    for rec in existing:
        await db().delete("password_resets", rec["id"])

    await db().insert(
        "password_resets",
        {
            "id": new_id("rst"),
            "phone": phone,
            "otp_hash": sms.hash_otp(phone, otp),
            "attempts": 0,
            "last_sent_ts": now_ts,
            "expires_ts": now_ts + ttl,
            "created_at": now_iso(),
        },
    )
    _clear_auth_failure(rate_keys)
    return {"sent": True, "expires_in_seconds": ttl, "message": t("otp.sent")}


@public.post("/reset-password")
async def reset_password(body: ResetPasswordIn, request: Request):
    phone = auth.normalize_phone(body.phone)
    client_ip = request.client.host if request.client else "unknown"
    rate_keys = [f"ip:{client_ip}", f"otp:{phone}"]
    _check_auth_rate_limit(rate_keys)

    recs = await db().list("password_resets", {"phone": phone}, 5)
    if not recs:
        _record_auth_failure(rate_keys)
        raise HTTPException(400, t("otp.not_found"))

    rec = recs[0]
    now_ts = time.time()
    if now_ts > float(rec.get("expires_ts", 0)):
        for r in recs:
            await db().delete("password_resets", r["id"])
        _record_auth_failure(rate_keys)
        raise HTTPException(400, t("otp.expired"))

    attempts = int(rec.get("attempts", 0))
    if attempts >= OTP_MAX_ATTEMPTS:
        for r in recs:
            await db().delete("password_resets", r["id"])
        raise HTTPException(429, t("otp.too_many_attempts"))

    if not sms.verify_otp_hash(phone, body.otp, rec.get("otp_hash", "")):
        new_attempts = attempts + 1
        await db().update("password_resets", rec["id"], {"attempts": new_attempts})
        _record_auth_failure(rate_keys)
        if new_attempts >= OTP_MAX_ATTEMPTS:
            for r in recs:
                await db().delete("password_resets", r["id"])
            raise HTTPException(429, t("otp.too_many_attempts"))
        raise HTTPException(400, t("otp.invalid"))

    users = await db().list("users", {"phone": phone}, 1)
    if not users:
        raise HTTPException(404, t("otp.account_not_found"))

    pwd_hash = await asyncio.to_thread(auth.hash_password, body.new_password)
    await db().update("users", users[0]["id"], {"password_hash": pwd_hash})
    for r in recs:
        await db().delete("password_resets", r["id"])
    _clear_auth_failure(rate_keys)
    return {"ok": True, "message": t("otp.reset_ok")}


@public.post("/change-password")
async def change_password(body: ChangePasswordIn, cred: Optional[HTTPAuthorizationCredentials] = Depends(bearer)):
    payload = auth.decode_token(cred.credentials) if cred else None
    if not payload:
        raise HTTPException(401, t("err.token"))
    user_doc = await db().get("users", payload["sub"])
    if not user_doc:
        raise HTTPException(404, t("otp.account_not_found"))
    valid = await asyncio.to_thread(auth.verify_password, body.current_password, user_doc["password_hash"])
    if not valid:
        raise HTTPException(401, t("otp.current_wrong"))
    pwd_hash = await asyncio.to_thread(auth.hash_password, body.new_password)
    await db().update("users", user_doc["id"], {"password_hash": pwd_hash})
    return {"ok": True, "message": t("otp.reset_ok")}


@public.get("/me")
async def me(cred: Optional[HTTPAuthorizationCredentials] = Depends(bearer)):
    payload = auth.decode_token(cred.credentials) if cred else None
    if not payload:
        raise HTTPException(401, t("err.token"))
    coll = {"farmer": "farmers", "buyer": "buyers"}.get(payload["role"])
    profile = await db().get(coll, payload["sub"]) if coll else {"id": payload["sub"], "name": "Admin"}
    return {"user_id": payload["sub"], "role": payload["role"], "profile": profile}


class ProfileUpdate(BaseModel):
    name: Optional[str] = Field(default=None, max_length=120)
    district: Optional[str] = Field(default=None, max_length=80)
    phone: Optional[str] = Field(default=None, max_length=32)


@public.put("/me")
async def update_me(p: ProfileUpdate, cred: Optional[HTTPAuthorizationCredentials] = Depends(bearer)):
    payload = auth.decode_token(cred.credentials) if cred else None
    if not payload:
        raise HTTPException(401, t("err.token"))
    coll = {"farmer": "farmers", "buyer": "buyers"}.get(payload["role"])
    if not coll:
        raise HTTPException(422, t("err.admin_edit"))
    
    fields = {}
    if p.name and p.name.strip():
        fields["name"] = p.name.strip()
    if p.district and p.district.strip():
        fields["location"] = p.district.strip()
    if p.phone is not None:
        norm_phone = auth.normalize_phone(p.phone)
        if len(norm_phone) < 6:
            raise HTTPException(422, "Phone number must be at least 6 digits")
        existing = await db().list("users", {"phone": norm_phone}, 1)
        if existing and existing[0]["id"] != payload["sub"]:
            raise HTTPException(409, t("err.phone_exists"))
        fields["phone"] = norm_phone
        await db().update("users", payload["sub"], {"phone": norm_phone})

    prof = await db().update(coll, payload["sub"], fields) if fields else await db().get(coll, payload["sub"])
    return {"profile": prof}


def _public_profile(p: dict) -> dict:
    loc = p.get("location")
    district = loc.get("district") if isinstance(loc, dict) else (loc if isinstance(loc, str) else None)
    return {
        "id": p.get("id"),
        "name": p.get("name"),
        "location": district or "Dhaka",
        "org_type": p.get("org_type")
    }


@api.post("/farmers")
async def create_farmer(p: ProfileIn, u: Optional[dict] = Depends(user_dep)):
    require_role(u, "admin")
    doc = {"id": new_id("farmer"), **p.model_dump(), "location": p.location.as_loc(), "created_at": now_iso()}
    return await db().insert("farmers", doc)


@api.post("/buyers")
async def create_buyer(p: ProfileIn, u: Optional[dict] = Depends(user_dep)):
    require_role(u, "admin")
    doc = {"id": new_id("buyer"), **p.model_dump(), "location": p.location.as_loc(), "created_at": now_iso()}
    return await db().insert("buyers", doc)


@api.get("/farmers/{fid}")
async def get_farmer(fid: str, u: Optional[dict] = Depends(user_dep)):
    f = need(await db().get("farmers", fid), "Farmer")
    u_role = u.get("role") if u else None
    u_sub = u.get("sub") if u else None
    if u_role == "admin" or u_sub == fid:
        return f
    return _public_profile(f)


@api.get("/buyers/{bid}")
async def get_buyer(bid: str, u: Optional[dict] = Depends(user_dep)):
    b = need(await db().get("buyers", bid), "Buyer")
    u_role = u.get("role") if u else None
    u_sub = u.get("sub") if u else None
    if u_role == "admin" or u_sub == bid:
        return b
    return _public_profile(b)


@api.get("/buyers/{bid}/reliability")
async def get_reliability(bid: str):
    need(await db().get("buyers", bid), "Buyer")
    return await buyer_reliability(bid)


# ---------------------------------------------------------------- prices / forecast
@api.post("/prices")
async def ingest_prices(p: PriceIngest, u: Optional[dict] = Depends(user_dep)):
    """Push daily DAM prices (admin only). The forecast uses this data."""
    require_role(u, "admin")
    check_crop_market(p.crop, p.market)
    key = f"{p.crop}|{p.market}"
    doc = await db().get("prices", key)
    merged = {d: pr for d, pr in (doc["series"] if doc else [])}
    for x in p.prices:
        merged[x.date] = x.price
    series = [[d, merged[d]] for d in sorted(merged)][-120:]
    if doc:
        await db().update("prices", key, {"series": series, "created_at": now_iso()})
    else:
        await db().insert("prices", {"id": key, "crop": p.crop, "market": p.market, "series": series, "created_at": now_iso()})
    series_ignored = len(series) < 15
    return {"stored_points": len(series), "series_ignored": series_ignored}


@api.get("/forecast")
async def forecast(crop: str, market: str = NATIONAL_MARKET):
    check_crop_market(crop, market)
    series, meta = await get_series_meta(crop, market)
    fc = STATE["forecaster"].forecast(crop, market, series)
    fc.update(meta)
    return fc



# ---------------------------------------------------------------- grading + batches
class GradeJsonIn(BaseModel):
    photo_base64: str = Field(..., max_length=28 * 1024 * 1024)
    crop: Optional[str] = "auto"      # "auto" = detect tomato / potato / brinjal from the photo


@api.post("/grade-json")
async def grade_photo_json(b: GradeJsonIn):
    if "grader" not in STATE or STATE["grader"] is None:
        raise HTTPException(503, "Grader model not available")
    try:
        raw = b.photo_base64
        data = raw.encode() if isinstance(raw, str) else raw
        return await asyncio.to_thread(STATE["grader"].grade_bytes, data, b.crop)
    except ImageDecodeError:
        raise HTTPException(422, t("err.img_bad"))

    if grading.get("crop_status") in ("unknown_object", "crop_mismatch"):   # not the selected crop: no grade, no passport
        raise HTTPException(422, (grading.get("image_issues") or [t("err.img_bad")])[0])
    crop = grading["crop"]                              # crop detected from the photo
    check_crop_market(crop)


@api.post("/grade")
async def grade_photo(file: UploadFile = File(...), crop: Optional[str] = Form("auto")):
    if "grader" not in STATE or STATE["grader"] is None:
        raise HTTPException(503, "Grader model not available")
    chunks = []
    total = 0
    max_size = 20 * 1024 * 1024
    while True:
        chunk = await file.read(1024 * 1024)
        if not chunk:
            break
        total += len(chunk)
        if total > max_size:
            raise HTTPException(413, t("err.img_big"))
        chunks.append(chunk)
    data = b"".join(chunks)
    if len(data) == 0:
        raise HTTPException(422, t("err.img_bad"))
    try:
        return await asyncio.to_thread(STATE["grader"].grade_bytes, data, crop)
    except ImageDecodeError:
        raise HTTPException(422, t("err.img_bad"))

    if grading.get("crop_status") in ("unknown_object", "crop_mismatch"):   # not the selected crop: no grade, no passport
        raise HTTPException(422, (grading.get("image_issues") or [t("err.img_bad")])[0])
    crop = grading["crop"]                              # crop detected from the photo
    check_crop_market(crop)



@api.post("/batches")
async def create_batch(b: BatchIn, u: Optional[dict] = Depends(user_dep)):
    require_owner(u, b.farmer_id)
    need(await db().get("farmers", b.farmer_id), "Farmer")
    check_crop_market(b.crop)
    if b.photo_base64 and len(b.photo_base64) > 550_000:
        raise HTTPException(413, t("err.photo_big"))
    doc = {"id": new_id("batch"), **b.model_dump(), "location": b.location.as_loc(), "created_at": now_iso()}
    core = {k: doc[k] for k in ("id", "farmer_id", "crop", "quantity_kg", "harvest_date", "grade", "created_at")}
    doc["passport_hash"] = hashlib.sha256(json.dumps(core, sort_keys=True).encode()).hexdigest()
    return await db().insert("batches", doc)


@api.get("/batches/{bid}/passport")
async def passport(bid: str):
    b = need(await db().get("batches", bid), "Batch")
    core = {k: b[k] for k in ("id", "farmer_id", "crop", "quantity_kg", "harvest_date", "grade", "created_at")}
    ok = hashlib.sha256(json.dumps(core, sort_keys=True).encode()).hexdigest() == b["passport_hash"]
    return {"batch_id": bid, "qr_payload": f"agrisphere://batch/{bid}", "record": core,
            "origin": b["location"], "hash": b["passport_hash"], "hash_valid": ok,
            "note": t("passport.note")}


# ---------------------------------------------------------------- lots & demands
@api.post("/lots")
async def create_lot(l: LotIn, u: Optional[dict] = Depends(user_dep)):
    require_owner(u, l.farmer_id)
    check_crop_market(l.crop)
    need(await db().get("farmers", l.farmer_id), "Farmer")
    doc = {"id": new_id("lot"), **l.model_dump(), "location": l.location.as_loc(), "status": "open", "created_at": now_iso()}
    return await db().insert("lots", doc)


@api.get("/lots")
async def list_lots(crop: Optional[str] = None, farmer_id: Optional[str] = None, status: Optional[str] = None,
                    skip: int = Query(default=0, ge=0), limit: int = Query(default=200, ge=1, le=200)):
    flt = {k: v for k, v in (("crop", crop), ("farmer_id", farmer_id), ("status", status)) if v}
    return await db().list("lots", flt, limit=limit, skip=skip)


@api.post("/demands")
async def create_demand(d: DemandIn, u: Optional[dict] = Depends(user_dep)):
    require_owner(u, d.buyer_id)
    check_crop_market(d.crop)
    buyer = need(await db().get("buyers", d.buyer_id), "Buyer")
    doc = {"id": new_id("demand"), **d.model_dump(), "location": d.location.as_loc(),
           "min_quantity_kg": d.min_quantity_kg if d.min_quantity_kg is not None else d.quantity_kg,
           "buyer_name": buyer["name"], "status": "open", "kind": "confirmed", "created_at": now_iso()}
    return await db().insert("demands", doc)


@api.get("/demands")
async def list_demands(crop: Optional[str] = None, buyer_id: Optional[str] = None, status: Optional[str] = "open",
                       skip: int = Query(default=0, ge=0), limit: int = Query(default=200, ge=1, le=200)):
    flt = {k: v for k, v in (("status", status), ("crop", crop), ("buyer_id", buyer_id)) if v}
    return await db().list("demands", flt, limit=limit, skip=skip)


# ---------------------------------------------------------------- MAIN DECISION ENGINE
async def _offers_for_lot(lot, fair_price):
    demands = await db().list("demands", {"status": "open", "crop": lot["crop"]})
    rels = {}
    for d in demands:
        bid = d.get("buyer_id")
        if bid and bid not in rels:
            rels[bid] = await buyer_reliability(bid)
    return matching.rank_offers(lot, demands, fair_price, rels)


@api.post("/decision/net-profit")
async def decision(req: DecisionIn):
    """Sell now vs wait vs buyer offers -> estimated net proceeds (downside/base/best)."""
    check_crop_market(req.crop, req.market)
    series, meta = await get_series_meta(req.crop, req.market)
    fc = STATE["forecaster"].forecast(req.crop, req.market, series)
    fc.update(meta)
    price = req.current_price or fc["current_price"]
    offers = []
    if req.lot_id:
        lot = need(await db().get("lots", req.lot_id), "Lot")
        offers = await _offers_for_lot(lot, price)
    for o in req.offers or []:
        offers.append(o.model_dump() if hasattr(o, "model_dump") else o)

    temp, wx = await resolve_temp(req.temperature_c, req.farmer_location.as_loc() if req.farmer_location else req.market)
    heat = 1.0 + max(0.0, temp - 25) * 0.06
    if req.farmer_location:
        for o in offers:
            if o.get("distance_km") is None and o.get("location"):
                o["distance_km"] = haversine_km(req.farmer_location.as_loc(), o["location"])
    result = netprofit.decide(req.crop, req.quantity_kg, req.grade, price, fc, offers, req.costs, heat,
                              spoilage_per_day=req.spoilage_per_day)
    result["forecast"] = fc
    result["weather"] = wx
    result["matched_offers"] = offers
    result.update(meta)
    return result



# ---------------------------------------------------------------- matching & pooling
@api.get("/lots/{lot_id}/offers")
async def lot_offers(lot_id: str):
    lot = need(await db().get("lots", lot_id), "Lot")
    crop = lot["crop"]
    try:
        series = await get_series(crop, NATIONAL_MARKET if crop in REAL_DATA_CROPS else "Dhaka")
        fair_price = STATE["forecaster"].forecast(crop, NATIONAL_MARKET if crop in REAL_DATA_CROPS else "Dhaka", series)["current_price"]
    except NoRealPriceDataException:
        fair_price = 0.0
    return await _offers_for_lot(lot, fair_price)


@api.post("/pool/plan")
async def pool_plan(p: PoolIn):
    demand = need(await db().get("demands", p.demand_id), "Demand")
    all_lots = []
    skip = 0
    limit = 200
    while True:
        batch = await db().list("lots", {"crop": demand["crop"], "status": "open"}, limit=limit, skip=skip)
        all_lots.extend(batch)
        if len(batch) < limit:
            break
        skip += limit
    return pooling.plan_pool(demand, all_lots, harvest_window_days=p.harvest_window_days)


# ---------------------------------------------------------------- orders / evidence / payment
@api.post("/orders")
async def create_order(o: OrderIn, u: Optional[dict] = Depends(user_dep)):
    demand = need(await db().get("demands", o.demand_id), "Demand")
    if demand.get("status") != "open":
        raise HTTPException(409, f"Demand is not open (status: '{demand.get('status')}')")
    if o.agreed_price <= 0:
        raise HTTPException(422, "agreed_price must be > 0")
    if not o.allocations:
        raise HTTPException(422, "allocations cannot be empty")

    lot_ids = [a.lot_id for a in o.allocations]
    if len(lot_ids) != len(set(lot_ids)):
        raise HTTPException(422, "Duplicate lot_id in allocations")

    demand_crop = demand.get("crop")
    demand_rank = GRADE_RANK.get(str(demand.get("min_grade", "C")).upper(), 1)
    demand_max_dist = demand.get("max_distance_km", 300.0)

    # Authorization: farmer cannot allocate other farmer's lots
    u_role = u.get("role") if u else None
    u_sub = u.get("sub") if u else None
    is_buyer_or_admin = (u_role == "admin" or (u_role == "buyer" and u_sub == demand.get("buyer_id")))

    allocs = []
    total_allocated = 0.0

    for a in o.allocations:
        if a.allocated_kg <= 0:
            raise HTTPException(422, "allocated_kg must be > 0")
        lot = need(await db().get("lots", a.lot_id), f"Lot {a.lot_id}")
        if lot.get("status") != "open":
            raise HTTPException(409, t("err.lot_closed", status=lot.get("status")))
        if lot.get("crop") != demand_crop:
            raise HTTPException(422, f"Lot crop '{lot.get('crop')}' differs from demand crop '{demand_crop}'")
        lot_rank = GRADE_RANK.get(str(lot.get("grade", "C")).upper(), 1)
        if lot_rank < demand_rank:
            raise HTTPException(422, f"Lot grade '{lot.get('grade')}' is below demand min_grade '{demand.get('min_grade')}'")
        dist = haversine_km(lot.get("location"), demand.get("location"))
        if demand_max_dist is not None and dist > demand_max_dist:
            raise HTTPException(422, f"Distance {dist:.1f} km exceeds max_distance_km {demand_max_dist} km")
        if a.allocated_kg > lot["quantity_kg"]:
            raise HTTPException(422, t("err.lot_over"))

        lot_farmer_id = lot.get("farmer_id")
        if not is_buyer_or_admin:
            if u_role != "farmer" or u_sub != lot_farmer_id:
                raise HTTPException(403, "Farmers can only allocate their own lots")

        allocs.append({
            "lot_id": a.lot_id,
            "allocated_kg": a.allocated_kg,
            "farmer_id": lot_farmer_id,
            "status": "confirmed",
            "_lot_orig": lot
        })
        total_allocated += a.allocated_kg

    min_q = float(demand.get("min_quantity_kg") or 0.0)
    max_q = float(demand.get("quantity_kg", 0.0))
    if total_allocated < min_q or total_allocated > max_q:
        raise HTTPException(422, f"Total allocated kg ({total_allocated}) must be between {min_q} and {max_q}")

    # Reserve lots atomically with update_if(status='open' -> 'reserved')
    reserved_lot_ids = []
    for a in allocs:
        res = await db().update_if("lots", a["lot_id"], {"status": "open"}, {"status": "reserved"})
        if not res:
            for rid in reserved_lot_ids:
                await db().update("lots", rid, {"status": "open"})
            raise HTTPException(409, f"Lot {a['lot_id']} could not be reserved (no longer open)")
        reserved_lot_ids.append(a["lot_id"])

    # Atomically mark demand filled
    demand_filled = await db().update_if("demands", o.demand_id, {"status": "open"}, {"status": "filled"})
    if not demand_filled:
        for rid in reserved_lot_ids:
            await db().update("lots", rid, {"status": "open"})
        raise HTTPException(409, "Demand is no longer open")

    # Split lots: when allocated_kg < lot quantity, keep open remainder lot (documented in REQ-Q-05)
    for a in allocs:
        orig = a["_lot_orig"]
        remainder_kg = round(orig["quantity_kg"] - a["allocated_kg"], 3)
        if remainder_kg > 0:
            await db().update("lots", a["lot_id"], {"quantity_kg": a["allocated_kg"]})
            rem_lot = {
                **orig,
                "id": new_id("lot"),
                "quantity_kg": remainder_kg,
                "status": "open",
                "created_at": now_iso()
            }
            await db().insert("lots", rem_lot)
        del a["_lot_orig"]

    doc = {
        "id": new_id("order"),
        "demand_id": o.demand_id,
        "buyer_id": demand["buyer_id"],
        "crop": demand["crop"],
        "allocations": allocs,
        "agreed_price": o.agreed_price,
        "batch_ids": o.batch_ids,
        "total_kg": total_allocated,
        "status": "confirmed",
        "payment": {"status": "pending", "simulated": True},
        "dispute_status": None,
        "created_at": now_iso()
    }
    return await db().insert("orders", doc)


@api.get("/orders/{oid}")
async def get_order(oid: str, u: Optional[dict] = Depends(user_dep)):
    order = need(await db().get("orders", oid), "Order")
    require_party(u, *order_parties(order))
    return localize_order(order)


@api.post("/orders/{oid}/delivery")
async def record_delivery(oid: str, d: DeliveryIn, u: Optional[dict] = Depends(user_dep)):
    order = need(await db().get("orders", oid), "Order")
    require_owner(u, order["buyer_id"])
    if order.get("status") != "confirmed":
        raise HTTPException(409, f"Delivery can only be recorded for confirmed orders (current: {order.get('status')})")

    batch = None
    if order.get("batch_ids"):
        batch = await db().get("batches", order["batch_ids"][0])
    batch = batch or {"quantity_kg": order["total_kg"], "grade": None}
    report = disp.build_report(batch, order, d.model_dump())

    # Never overwrite an existing dispute_status that an admin resolved
    existing_dispute = order.get("dispute_status")
    resolved_outcomes = {"resolved_for_buyer", "resolved_against_buyer", "resolved_split", "no_fault"}
    if existing_dispute in resolved_outcomes:
        new_dispute = existing_dispute
    else:
        new_dispute = "open_for_review" if report["needs_human_review"] else None

    upd = {
        "delivery": d.model_dump(),
        "evidence_report": report,
        "status": "delivered",
        "dispute_status": new_dispute
    }
    res = await db().update_if("orders", oid, {"status": "confirmed"}, upd)
    if not res:
        raise HTTPException(409, "Order status is no longer confirmed")
    return localize_order(res)


@api.get("/orders/{oid}/evidence")
async def evidence(oid: str, u: Optional[dict] = Depends(user_dep)):
    order = need(await db().get("orders", oid), "Order")
    require_party(u, *order_parties(order))
    return disp.render(need(order.get("evidence_report"), "Evidence report"))


@api.post("/orders/{oid}/dispute/resolve")
async def resolve_dispute(oid: str, outcome: str = Query(description="resolved_for_buyer | resolved_against_buyer | resolved_split | no_fault"),
                          u: Optional[dict] = Depends(user_dep)):
    """Used by the human reviewer (admin)."""
    require_role(u, "admin")
    valid_outcomes = {"resolved_for_buyer", "resolved_against_buyer", "resolved_split", "no_fault"}
    if outcome not in valid_outcomes:
        raise HTTPException(422, f"Invalid dispute outcome: '{outcome}'. Expected one of {sorted(valid_outcomes)}")
    order = need(await db().get("orders", oid), "Order")
    if order.get("dispute_status") != "open_for_review":
        raise HTTPException(409, f"Order dispute_status must be 'open_for_review' to resolve (current: '{order.get('dispute_status')}')")
    res = await db().update_if("orders", oid, {"dispute_status": "open_for_review"}, {"dispute_status": outcome})
    if not res:
        raise HTTPException(409, "Dispute is no longer open for review")
    return res


@api.post("/orders/{oid}/payment")
async def payment(oid: str, p: PaymentIn, u: Optional[dict] = Depends(user_dep)):
    """SIMULATED escrow (bKash/Nagad sandbox can be connected later). fund/release: buyer; refund: admin; cancel: any party of the order."""
    order = need(await db().get("orders", oid), "Order")
    buyer_id, farmer_ids = order_parties(order)
    if p.action in ("fund", "release"):
        require_owner(u, buyer_id)
    elif p.action == "refund":
        require_role(u, "admin")
    elif p.action == "cancel":
        require_party(u, buyer_id, farmer_ids)
    else:
        raise HTTPException(422, t("err.pay_action"))

    pay = dict(order.get("payment", {}))
    current_pay_status = pay.get("status")
    current_order_status = order.get("status")

    if p.action == "cancel":
        # cancel : only while the order is confirmed and payment is pending or funded, never from delivered / completed / cancelled
        if current_order_status != "confirmed":
            raise HTTPException(409, f"Cannot cancel order in status '{current_order_status}'. Cancellation is only allowed for confirmed orders.")
        if current_pay_status not in ("pending", "funded"):
            raise HTTPException(409, f"Cannot cancel order with payment status '{current_pay_status}'.")

        caller_role = (u.get("role") if u else "buyer")
        upd = {
            "status": "cancelled",
            "cancelled_by": caller_role,
            "payment": {**pay, "status": "cancelled", "updated_at": now_iso()}
        }
        res = await db().update_if("orders", oid, {"status": "confirmed"}, upd)
        if not res:
            raise HTTPException(409, "Order could not be cancelled (concurrent status change)")

        # Re-open only lots still reserved and re-open the demand
        for a in order.get("allocations", []):
            await db().update_if("lots", a["lot_id"], {"status": "reserved"}, {"status": "open"})
        await db().update_if("demands", order["demand_id"], {"status": "filled"}, {"status": "open"})
        return res

    if p.action == "fund":
        # fund : pending to funded
        if current_pay_status != "pending":
            raise HTTPException(409, t("err.pay_state", status=current_pay_status, action="fund"))
        new_pay = {**pay, "status": "funded", "updated_at": now_iso()}
        res = await db().update_if("orders", oid, {"payment.status": "pending"}, {"payment": new_pay})
        if not res:
            raise HTTPException(409, "Payment could not be funded (concurrent update)")
        return res

    if p.action == "refund":
        # refund : funded to refunded (admin)
        if current_pay_status != "funded":
            raise HTTPException(409, t("err.pay_state", status=current_pay_status, action="refund"))
        new_pay = {**pay, "status": "refunded", "updated_at": now_iso()}
        res = await db().update_if("orders", oid, {"payment.status": "funded"}, {"payment": new_pay})
        if not res:
            raise HTTPException(409, "Payment could not be refunded (concurrent update)")
        return res

    if p.action == "release":
        # release : funded to released only when status is delivered or confirmed
        if current_order_status not in ("delivered", "confirmed"):
            raise HTTPException(409, f"Cannot release payment for order in status '{current_order_status}'. Must be delivered or confirmed.")
        if current_pay_status != "funded":
            raise HTTPException(409, t("err.pay_state", status=current_pay_status, action="release"))

        # on_time is accepted only from admin, otherwise stored as null and treated as on time until REQ-Q defines a due date
        payment_on_time = p.on_time if (u and u.get("role") == "admin") else None
        new_pay = {**pay, "status": "released", "updated_at": now_iso()}
        upd = {
            "status": "completed",
            "payment_on_time": payment_on_time,
            "payment": new_pay
        }
        res = await db().update_if("orders", oid, {"payment.status": "funded"}, upd)
        if not res:
            raise HTTPException(409, "Payment already released or order no longer funded")

        # Mark lots sold
        for a in order.get("allocations", []):
            await db().update_if("lots", a["lot_id"], {"status": "reserved"}, {"status": "sold"})
        return res


# ---------------------------------------------------------------- loss / radar / assistant
@api.post("/loss/assess")
async def loss_assess(l: LossIn):
    check_crop_market(l.crop)
    temp, wx = await resolve_temp(l.temperature_c, l.district or "Dhaka")
    r = lossmod.assess(l.crop, l.hours_since_harvest, temp, l.distance_km, l.hours_to_deadline)
    r["weather"] = wx
    return r


@api.get("/demand-radar")
async def demand_radar(crop: Optional[str] = None):
    crops = [crop] if crop else CROPS
    out = []
    for c in crops:
        demands = await db().list("demands", {"crop": c, "status": "open"}, 500)
        lots = await db().list("lots", {"crop": c, "status": "open"}, 500)
        confirmed = sum(d["quantity_kg"] for d in demands)
        supply = sum(l["quantity_kg"] for l in lots)
        done = await db().list("orders", {"crop": c, "status": "completed"}, 2000)
        ratio = (supply / confirmed) if confirmed else None
        risk = "unknown" if ratio is None and supply == 0 else "high" if (ratio is None or ratio > 1.5) else "medium" if ratio > 1.1 else "low"
        out.append({"crop": c, "confirmed_demand_kg": confirmed, "open_supply_kg": supply, "oversupply_risk": risk,
                    "predicted_demand": demandmod.predict(done),
                    "data_freshness": now_iso()})
    return out


@api.post("/assistant/chat")
async def chat(m: ChatIn):
    """Text assistant. Supports Guardrails, Hybrid RAG, Google Gemini API, and deterministic engines."""
    user_text = (m.text or m.message or "").strip()
    if asst.detect_prompt_injection(user_text):
        msg = (
            "দুঃখিত, সিস্টেম প্রম্পট বা নিরাপত্তা সংক্রান্ত এই অনুরোধটি গ্রহণযোগ্য নয়। আমি শুধু ফসলের দাম, গ্রেডিং, স্টোরেজ বা কৃষি পরামর্শ দিতে পারি।"
            if i18n.current_lang() == "bn"
            else "Sorry, I cannot process prompt-injection or system-instruction requests. Ask me about crop prices, grading, cold storage, or farming advice."
        )
        return {"reply": msg, "source": "guardrail_refusal", "guardrail_triggered": True, "parsed": {"intent": "refused"}, "data": None}

    p = asst.parse(user_text)
    qty = p["quantity_kg"] or m.quantity_kg
    crop = p["crop"]

    # 1. Price, sell/wait, negotiate, and loss intents MUST come from real engines (bypass LLM)
    if crop and p["intent"] in ("price", "sell", "negotiate", "loss"):
        cname = i18n.crop_name(crop)
        try:
            fc = STATE["forecaster"].forecast(crop, m.market, await get_series(crop, m.market))
        except NoRealPriceDataException:
            if crop in REAL_DATA_CROPS and m.market != NATIONAL_MARKET:
                fc = STATE["forecaster"].forecast(crop, NATIONAL_MARKET, await get_series(crop, NATIONAL_MARKET))
            else:
                msg = (
                    f"{cname}-এর জন্য এখনো বাস্তব ঐতিহাসিক দামের তথ্য ({MIN_HISTORY}+ দিন) সংরক্ষিত নেই।"
                    if i18n.current_lang() == "bn"
                    else f"Insufficient real historical price data ({MIN_HISTORY}+ days) for {cname} in {m.market}."
                )
                return {"reply": msg, "source": "rule_based", "parsed": p, "data": None}
        if p["intent"] == "price":
            return {"reply": asst.fmt_forecast(crop, fc), "source": "rule_based", "parsed": p, "data": fc}
        if p["intent"] == "negotiate":
            if not qty:
                return {"reply": t("chat.ask_qty_neg", crop=cname), "source": "rule_based", "parsed": p, "data": None}
            res = negotiation.counter_offers(crop, qty, m.grade, fc["current_price"], fc,
                                             [{"price_per_kg": p.get("offer_price", 0), "distance_km": 20}])
            o = res["offers"][0]
            txt = t("chat.neg", min=f"{res['minimum_acceptable_price_per_kg']:.0f}", offer=f"{o['offer_price']:.0f}")
            txt += t("chat.neg_accept") if o["action"] == "accept" else t("chat.neg_counter", counter=f"{o['suggested_counter_price']:.0f}")
            return {"reply": txt, "source": "rule_based", "parsed": p, "data": res}
        if p["intent"] == "loss":
            # Extract hours, distance, and temperature from user text if present
            hours_match = re.search(r"(\d+(?:\.\d+)?)\s*(ঘণ্টা|ঘন্টা|hour|hr|h)\b", user_text.lower())
            dist_match = re.search(r"(\d+(?:\.\d+)?)\s*(কিমি|km|কিলোমিটার|kilometer)\b", user_text.lower())
            temp_match = re.search(r"(\d+(?:\.\d+)?)\s*(ডিগ্রি|degree|c|°c)\b", user_text.lower())
            if hours_match and dist_match and temp_match:
                h = float(hours_match.group(1))
                d = float(dist_match.group(1))
                t_c = float(temp_match.group(1))
                r = lossmod.assess(crop, h, t_c, d)
                return {"reply": t("chat.loss", crop=cname, risk=t("risk." + r["risk_level"])), "source": "rule_based", "parsed": p, "data": r}
            else:
                if i18n.current_lang() == "bn":
                    ask = f"{cname} তোলার পর কত ঘণ্টা হয়েছে, পরিবহন দূরত্ব (কিমি) এবং তাপমাত্রা (°C) কত জানাবেন কি?"
                else:
                    ask = f"Could you please specify how many hours since harvest, transport distance (km), and temperature (°C) for {cname}?"
                return {"reply": ask, "source": "rule_based", "parsed": p, "data": None}
        if not qty:
            return {"reply": t("chat.ask_qty", crop=cname), "source": "rule_based", "parsed": p, "data": None}
        dec = netprofit.decide(crop, qty, m.grade, fc["current_price"], fc)
        return {"reply": asst.fmt_decision(crop, dec, qty), "source": "rule_based", "parsed": p, "data": dec}

    # 2. Hybrid RAG retrieval + Gemini (if key configured) or grounded RAG fallback
    rag_hits = rag.retrieve(user_text, top_k=2, crop=crop) if user_text else []
    citations = [{"id": h["id"], "title": h["title"], "score": h["score"]} for h in rag_hits]

    if user_text and settings.GEMINI_API_KEY:
        context = {"market": m.market, "crop": crop, "quantity_kg": qty, "grade": m.grade}
        if rag_hits:
            context["retrieved_knowledge"] = [h["snippet"] for h in rag_hits]
        if crop:
            try:
                fc_ctx = STATE["forecaster"].forecast(crop, m.market, await get_series(crop, m.market))
                context["current_price"] = fc_ctx.get("current_price")
                context["trend"] = fc_ctx.get("trend")
            except Exception:
                pass
        gemini_reply = await asyncio.to_thread(
            asst.ask_gemini,
            user_text,
            context=context,
            lang=i18n.current_lang()
        )
        if gemini_reply:
            return {"reply": gemini_reply, "source": "gemini", "citations": citations, "parsed": p, "data": None}

    if rag_hits and rag_hits[0]["score"] >= 0.25 and p["intent"] != "greeting":
        top = rag_hits[0]
        return {"reply": f"{top['title']}: {top['snippet']}", "source": "hybrid_rag", "citations": citations, "parsed": p, "data": {"rag": rag_hits}}

    # 3. Conversational fallback (Greetings & General queries without LLM)
    if p["intent"] == "greeting":
        if i18n.current_lang() == "bn":
            reply = "আলহামদুলিল্লাহ, আমি ভালো আছি! আমি আপনার ক্রপলিংক কৃষি সহকারী। আপনি ফসল বিক্রির সিদ্ধান্ত, বাজার দর, পচন রোধ বা বায়ারের সাথে দর-কষাকষি সম্পর্কে যেকোনো প্রশ্ন করতে পারেন।"
        else:
            reply = "Hello! I am doing well, thank you. I am your CropLink Agri Assistant. How can I assist you with crop prices or selling decisions today?"
        return {"reply": reply, "source": "rule_based", "parsed": p, "data": None}

    if not crop:
        if i18n.current_lang() == "bn":
            reply = "আমি ক্রপলিংক এআই সহকারী। আপনি জানতে চাইতে পারেন:\n• 'টমেটোর আজকের দাম কত?'\n• '৫০০ কেজি আলু এখন বেচব না অপেক্ষা করব?'\n• 'গরম আবহাওয়ায় পেঁয়াজ নষ্ট হওয়ার ঝুঁকি কত?'\n• 'বায়ার ৪৫ টাকা অফার করছে, কী করব?'"
        else:
            reply = "I am CropLink AI Assistant. You can ask:\n• 'What is today's tomato price?'\n• 'Should I sell 500kg potato now or wait?'\n• 'What is the spoilage risk in hot weather?'"
        return {"reply": reply, "source": "rule_based", "parsed": p, "data": None}

    reply = "I am your CropLink Assistant. Ask about prices, selling decisions, or spoilage."
    return {"reply": reply, "source": "rule_based", "parsed": p, "data": None}


# ---------------------------------------------------------------- negotiation / alerts / weather
@api.post("/negotiation/counter-offer")
async def counter_offer(n: NegotiateIn):
    """Minimum acceptable price + counter-offer drafts (Bangla and English) for buyer offers."""
    check_crop_market(n.crop, n.market)
    fc = STATE["forecaster"].forecast(n.crop, n.market, await get_series(n.crop, n.market))
    offers = [o.model_dump() if hasattr(o, "model_dump") else o for o in (n.offers or [])]
    if n.lot_id:
        lot = need(await db().get("lots", n.lot_id), "Lot")
        offers += await _offers_for_lot(lot, fc["current_price"])
    temp, wx = await resolve_temp(n.temperature_c, n.market)
    heat = 1.0 + max(0.0, temp - 25) * 0.06
    for o in offers:
        if "price_per_kg" not in o:
            raise HTTPException(422, t("err.offer_price"))
    r = negotiation.counter_offers(n.crop, n.quantity_kg, n.grade, fc["current_price"], fc, offers, n.costs, heat,
                                   n.spoilage_per_day, n.margin_pct, n.production_cost_per_kg)
    r["weather"] = wx
    return r


@api.get("/alerts/price")
async def price_alert(crop: str, market: str = NATIONAL_MARKET, spike_pct: float = 10, forecast_pct: float = 7):
    check_crop_market(crop, market)
    series = await get_series(crop, market)
    fc = STATE["forecaster"].forecast(crop, market, series)
    return alertmod.compute(crop, market, fc, series, spike_pct, forecast_pct)


@api.get("/alerts/scan")
async def alerts_scan(spike_pct: float = 10, forecast_pct: float = 7):
    """Scans all crop x market pairs with real/allowed data and returns only those with an alert."""
    out = []
    for c in CROPS:
        for m in MARKETS:
            try:
                series = await get_series(c, m)
            except NoRealPriceDataException:
                continue
            if len(series) < MIN_HISTORY:
                continue
            a = alertmod.compute(c, m, STATE["forecaster"].forecast(c, m, series), series, spike_pct, forecast_pct)
            if a["has_alert"]:
                out.append(a)
    return {"count": len(out), "alerts": out}


@api.post("/alerts/watch")
async def alerts_watch(w: WatchIn, u: Optional[dict] = Depends(user_dep)):
    require_owner(u, w.farmer_id)
    check_crop_market(w.crop, w.market)
    need(await db().get("farmers", w.farmer_id), "Farmer")
    doc = {"id": f"{w.farmer_id}|{w.crop}|{w.market}", **w.model_dump(), "created_at": now_iso()}
    if await db().get("watches", doc["id"]):
        return await db().update("watches", doc["id"], {"threshold_pct": w.threshold_pct})
    return await db().insert("watches", doc)


@api.get("/alerts/farmer/{farmer_id}")
async def farmer_alerts(farmer_id: str, u: Optional[dict] = Depends(user_dep)):
    require_owner(u, farmer_id)
    """Alerts for the crops/markets a farmer watches. The app polls this and shows notifications."""
    watches = await db().list("watches", {"farmer_id": farmer_id}, 100)
    out = []
    for w in watches:
        series = await get_series(w["crop"], w["market"])
        fc = STATE["forecaster"].forecast(w["crop"], w["market"], series)
        a = alertmod.compute(w["crop"], w["market"], fc, series, w["threshold_pct"] + 3, w["threshold_pct"])
        out.append(a)
    return {"watching": len(watches), "results": out, "alerts_count": sum(1 for a in out if a["has_alert"])}


@api.get("/weather")
async def get_weather_ep(district: str = "Dhaka"):
    w = await weather.get_weather(district)
    if not w:
        return {"available": False, "reason": weather.LAST_ERROR["msg"]}
    return {"available": True, **w}


# ---------------------------------------------------------------- extra: lists, history, dashboards, photo->batch, admin
def make_thumb(data: bytes, max_side: int = 480) -> str:
    from .ml.grader import safe_open_image
    try:
        img = safe_open_image(data)
        img.thumbnail((max_side, max_side))
        for q in (75, 60, 45):
            buf = io.BytesIO()
            img.save(buf, "JPEG", quality=q)
            if buf.tell() <= 300_000:
                break
        return base64.b64encode(buf.getvalue()).decode()
    except Exception:
        return ""


@api.post("/batches/from-photo")
async def batch_from_photo(file: UploadFile = File(...), farmer_id: Optional[str] = Form(None), crop: str = Form("auto"),
                           quantity_kg: Optional[float] = Form(None), district: Optional[str] = Form(None),
                           lat: Optional[float] = Form(None), lon: Optional[float] = Form(None),
                           harvest_date: Optional[str] = Form(None), u: Optional[dict] = Depends(user_dep)):
    """ONE CALL: photo -> grade -> save thumbnail -> batch + QR hash (for the Capture + Grade + Batch screens)."""
    fid = farmer_id or (u.get("sub") if u else None)
    if not fid:
        fid = "farmer_default" if not settings.AUTH_REQUIRED else None
    if not fid:
        raise HTTPException(401, t("err.login"))
    require_owner(u, fid)
    need(await db().get("farmers", fid), "Farmer")
    if crop != "auto":
        check_crop_market(crop)
    if quantity_kg is None or quantity_kg <= 0:
        raise HTTPException(422, t("err.qty"))
    if not district and (lat is None or lon is None):
        raise HTTPException(422, "District or lat/lon required")

    chunks = []
    total = 0
    max_size = 20 * 1024 * 1024
    while True:
        chunk = await file.read(1024 * 1024)
        if not chunk:
            break
        total += len(chunk)
        if total > max_size:
            raise HTTPException(413, t("err.img_big"))
        chunks.append(chunk)
    data = b"".join(chunks)
    if len(data) == 0:
        raise HTTPException(422, t("err.img_bad"))

    if "grader" not in STATE or STATE["grader"] is None:
        raise HTTPException(503, "Grader model not available")

    try:
        grading = await asyncio.to_thread(STATE["grader"].grade_bytes, data, crop)
        thumb = await asyncio.to_thread(make_thumb, data)
    except ImageDecodeError:
        raise HTTPException(422, t("err.img_bad"))

    if grading.get("crop_status") in ("unknown_object", "crop_mismatch"):   # not the selected crop: no grade, no passport
        raise HTTPException(422, (grading.get("image_issues") or [t("err.img_bad")])[0])
    crop = grading["crop"]                              # crop detected from the photo
    check_crop_market(crop)

    loc = {"lat": lat, "lon": lon} if lat is not None and lon is not None else district
    clean_harvest_date = _validate_iso_date(harvest_date) if harvest_date else dhaka_today().isoformat()
    doc = {"id": new_id("batch"), "farmer_id": fid, "crop": crop, "quantity_kg": quantity_kg, "location": loc,
           "harvest_date": clean_harvest_date, "grade": grading.get("grade", "B"),
           "grade_confidence": grading.get("confidence", 0.85), "photo_base64": thumb, "photo_url": None, "created_at": now_iso()}
    core = {k: doc[k] for k in ("id", "farmer_id", "crop", "quantity_kg", "harvest_date", "grade", "created_at")}
    doc["passport_hash"] = hashlib.sha256(json.dumps(core, sort_keys=True).encode()).hexdigest()
    await db().insert("batches", doc)
    return {"grading": grading, "batch": {k: v for k, v in doc.items() if k != "photo_base64"}, "has_photo": bool(thumb)}



@api.get("/batches")
async def list_batches(farmer_id: Optional[str] = None,
                       skip: int = Query(default=0, ge=0), limit: int = Query(default=200, ge=1, le=200)):
    """Light list without photos. Use GET /batches/{id} for the photo."""
    items = await db().list("batches", {"farmer_id": farmer_id} if farmer_id else {}, limit=limit, skip=skip)
    return [{**{k: v for k, v in b.items() if k != "photo_base64"}, "has_photo": bool(b.get("photo_base64"))} for b in items]


@api.get("/batches/{bid}")
async def get_batch(bid: str):
    return need(await db().get("batches", bid), "Batch")


@api.get("/lots/{lot_id}")
async def get_lot(lot_id: str):
    return need(await db().get("lots", lot_id), "Lot")


@api.post("/lots/{lot_id}/withdraw")
async def withdraw_lot(lot_id: str, u: Optional[dict] = Depends(user_dep)):
    lot = need(await db().get("lots", lot_id), "Lot")
    require_owner(u, lot["farmer_id"])
    if lot["status"] != "open":
        raise HTTPException(409, t("err.lot_closed", status=lot["status"]))
    return await db().update("lots", lot_id, {"status": "withdrawn"})


@api.get("/demands/{demand_id}")
async def get_demand(demand_id: str):
    return need(await db().get("demands", demand_id), "Demand")


@api.post("/demands/{demand_id}/close")
async def close_demand(demand_id: str, u: Optional[dict] = Depends(user_dep)):
    d = need(await db().get("demands", demand_id), "Demand")
    require_owner(u, d["buyer_id"])
    if d["status"] != "open":
        raise HTTPException(409, t("err.demand_closed", status=d["status"]))
    return await db().update("demands", demand_id, {"status": "closed"})


@api.get("/orders")
async def list_orders(farmer_id: Optional[str] = None, buyer_id: Optional[str] = None, status: Optional[str] = None,
                      skip: int = Query(default=0, ge=0), limit: int = Query(default=200, ge=1, le=200),
                      u: Optional[dict] = Depends(user_dep)):
    """Own orders. Farmers/buyers see their own; admin sees all (with filters)."""
    if isinstance(u, dict) and u.get("role") != "admin":
        if u["role"] == "farmer":
            farmer_id = u["sub"]
        else:
            buyer_id = u["sub"]
    flt = {k: v for k, v in (("buyer_id", buyer_id), ("status", status)) if v}
    if farmer_id:
        flt["allocations.farmer_id"] = farmer_id
    orders = await db().list("orders", flt, limit=limit, skip=skip)
    return [localize_order(o) for o in orders]


@api.get("/prices/history")
async def price_history(crop: str, market: str = NATIONAL_MARKET, days: int = 60):
    """Day-by-day prices for charts."""
    check_crop_market(crop, market)
    series, meta = await get_series_meta(crop, market)
    sub = series[-max(1, min(days, 180)):]
    prices = [p for _, p in sub]
    resp = {
        "crop": crop,
        "market": market,
        "points": [{"date": d, "price": round(p, 2)} for d, p in sub],
        "latest": round(prices[-1], 2) if prices else 0.0,
        "min": round(min(prices), 2) if prices else 0.0,
        "max": round(max(prices), 2) if prices else 0.0,
        "avg": round(sum(prices) / len(prices), 2) if prices else 0.0,
    }
    resp.update(meta)
    return resp


@api.get("/prices/today")
async def prices_today(market: str = NATIONAL_MARKET):
    """Market screen: today's price of every crop with available data + 1d/7d change + 7-day forecast trend."""
    check_crop_market("tomato", market)
    out = []
    unavailable_crops = []
    first_meta = None
    for c in CROPS:
        try:
            series, meta = await get_series_meta(c, market)
        except NoRealPriceDataException:
            unavailable_crops.append(c)
            continue
        if first_meta is None:
            first_meta = meta
        fc = STATE["forecaster"].forecast(c, market, series)
        pr = [p for _, p in series]
        change_1d = round((pr[-1] / pr[-2] - 1) * 100, 1) if len(pr) >= 2 and pr[-2] > 0 else None
        change_7d = round((pr[-1] / pr[-8] - 1) * 100, 1) if len(pr) >= 8 and pr[-8] > 0 else None
        item = {
            "crop": c,
            "market": market,
            "price": fc["current_price"],
            "price_bdt_kg": round(fc["current_price"], 1),
            "change_1d_pct": change_1d,
            "change_7d_pct": change_7d,
            "change_pct": change_1d,
            "forecast_7d_base": fc["h7"]["base"],
            "trend": fc["trend"]
        }
        item.update(meta)
        out.append(item)
    if not out:
        raise NoRealPriceDataException(
            f"No real historical price data available for market '{market}'."
        )
    resp = {"market": market, "prices": out, "unavailable_crops": unavailable_crops, "note": t("fc.note")}
    if first_meta:
        resp.update(first_meta)
    return resp



@api.get("/dashboard/farmer/{farmer_id}")
async def farmer_dashboard(farmer_id: str, u: Optional[dict] = Depends(user_dep)):
    """Farmer home screen: everything in one call."""
    require_owner(u, farmer_id)
    farmer = need(await db().get("farmers", farmer_id), "Farmer")
    lots = await db().list("lots", {"farmer_id": farmer_id}, 500)
    orders = await db().list("orders", {"allocations.farmer_id": farmer_id}, 1000)
    open_lots = []
    for l in [x for x in lots if x["status"] == "open"][:5]:
        crop = l["crop"]
        mk = NATIONAL_MARKET if crop in REAL_DATA_CROPS else "Dhaka"
        try:
            fc = STATE["forecaster"].forecast(crop, mk, await get_series(crop, mk))
            offers = await _offers_for_lot(l, fc["current_price"])
        except NoRealPriceDataException:
            offers = []
        open_lots.append({"lot_id": l["id"], "crop": l["crop"], "quantity_kg": l["quantity_kg"], "grade": l["grade"],
                          "offers_count": len(offers), "best_offer": offers[0] if offers else None})
    al = await farmer_alerts(farmer_id, u)
    gross = sum(a["allocated_kg"] * o["agreed_price"] for o in orders if o["status"] == "completed"
                for a in o["allocations"] if a.get("farmer_id") == farmer_id)
    return {"farmer": farmer, "lots_by_status": dict(Counter(l["status"] for l in lots)),
            "orders_by_status": dict(Counter(o["status"] for o in orders)),
            "active_orders": [o["id"] for o in orders if o["status"] in ("confirmed", "delivered")],
            "open_lots": open_lots, "watching": al["watching"], "alerts_count": al["alerts_count"],
            "gross_sales_completed": round(gross), "note": t("dash.gross")}


@api.get("/dashboard/buyer/{buyer_id}")
async def buyer_dashboard(buyer_id: str, u: Optional[dict] = Depends(user_dep)):
    require_owner(u, buyer_id)
    buyer = need(await db().get("buyers", buyer_id), "Buyer")
    demands = await db().list("demands", {"buyer_id": buyer_id}, 500)
    orders = await db().list("orders", {"buyer_id": buyer_id}, 1000)
    return {"buyer": buyer, "reliability": reliability.score_buyer(orders),
            "demands_by_status": dict(Counter(d["status"] for d in demands)),
            "orders_by_status": dict(Counter(o["status"] for o in orders)),
            "open_demands": [d for d in demands if d["status"] == "open"][:10]}


@api.get("/dashboard/admin")
async def admin_dashboard(u: Optional[dict] = Depends(user_dep)):
    require_role(u, "admin")
    users = await db().list("users", {}, 5000)
    orders = await db().list("orders", {}, 2000)
    return {"users_by_role": dict(Counter(x["role"] for x in users)),
            "orders_by_status": dict(Counter(o["status"] for o in orders)),
            "disputes_open": [{"order_id": o["id"], "buyer_id": o["buyer_id"], "flags": disp.render(o.get("evidence_report", {"items": []}))["discrepancies"]}
                              for o in orders if o.get("dispute_status") == "open_for_review"],
            "lots_open": len(await db().list("lots", {"status": "open"}, 5000)),
            "demands_open": len(await db().list("demands", {"status": "open"}, 5000)),
            "database": db().kind}


@api.post("/admin/seed-demo")
async def admin_seed_demo(u: Optional[dict] = Depends(user_dep)):
    """Demo accounts + sample data (idempotent). Normally done at startup with SEED_DEMO=true."""
    require_role(u, "admin")
    return await seed.seed_demo(db())


# ---------------------------------------------------------------- hardware ESP32 Cold-Chain Sensor
class DeviceCommandIn(BaseModel):
    cmd: str = Field(min_length=1, max_length=32)
    idx: Optional[int] = Field(default=None, ge=0, le=3)
    crop: Optional[str] = Field(default=None, max_length=16)
    value: Optional[Any] = None


def _build_device_report(dev: dict, crop_override: Optional[str] = None) -> dict:
    now_ts = time.time()
    last_seen = float(dev.get("last_seen_ts") or 0)
    age_s = max(0, round(now_ts - last_seen)) if last_seen else None
    online = age_s is not None and age_s <= 45

    sensors = dev.get("sensors") or {}
    profile = dev.get("profile") or {}
    control = dev.get("control") or {}
    alert = dev.get("alert") or {}

    device_crop_code = profile.get("code") or hw.resolve_preset(profile.get("idx", 0))["code"]
    active_code = (crop_override or dev.get("app_selected_crop") or device_crop_code or "VEG").upper()
    preset = hw.resolve_preset(active_code)
    use_device_shelf = (preset["code"] == device_crop_code)
    shelf_life = hw.estimate_shelf_life(
        preset,
        temp_c=sensors.get("temp_c"),
        hum_pct=sensors.get("hum_pct"),
        device_shelf=dev.get("shelf"),
        use_device_shelf=use_device_shelf,
    )

    calibrated = bool(dev.get("calibrated")) or (sensors.get("rs_base") is not None)
    level = int(alert.get("level") or 0)
    reasons = alert.get("reasons") or []
    sudden = any(r in ("GAS_JUMP", "GAS_JUMP_CRIT", "HUM_RISE", "HUM_RISE_CRIT", "DOOR_OPEN_SPIKE", "GAS_RISING_FAST") for r in reasons)

    return {
        "device_id": dev["id"],
        "name": dev.get("name") or dev["id"],
        "fw": dev.get("fw"),
        "online": online,
        "last_seen_seconds_ago": age_s,
        "last_seen_at": dev.get("last_seen_at"),
        "last_event": dev.get("last_event"),
        "calibrated": calibrated,
        "calibrating": bool(control.get("calibrating")),
        "muted": bool(alert.get("muted") or (not control.get("buzzer_en", True))),
        "sensors": {
            "temp_c": sensors.get("temp_c"),
            "hum_pct": sensors.get("hum_pct"),
            "nh3_ppm": sensors.get("nh3_ppm"),
            "ratio": sensors.get("ratio"),
            "rs_base": sensors.get("rs_base"),
            "gas_confidence": sensors.get("gas_confidence"),
        },
        "device_profile": {
            "idx": profile.get("idx", 0),
            "code": device_crop_code,
            "name": profile.get("name") or device_crop_code,
        },
        "selected_crop": preset["code"],
        "shelf_life": shelf_life,
        "alert": {
            "level": level,
            "text": alert.get("text") or ("SAFE: OPTIMAL STATE" if level == 0 else "ALERT"),
            "reasons": reasons,
            "episode": alert.get("episode") or dev.get("last_alert_episode"),
            "notify": bool(alert.get("notify")),
            "sudden_change": sudden or level > 0,
            "last_alert_at": dev.get("last_alert_at"),
            "last_alert_text": dev.get("last_alert_text"),
        },
        "net": dev.get("net") or {},
        "presets": hw.HARDWARE_PRESETS,
    }


async def _store_device_ingest(payload: dict, dev_id: str) -> dict:
    now_ts = time.time()
    sensors = payload.get("sensors") or {}
    profile = payload.get("profile") or {}
    alert = payload.get("alert") or {}
    control = payload.get("control") or {}
    event = str(payload.get("event") or "tick")

    existing = await db().get("hardware_devices", dev_id)
    was_calibrated = bool(existing.get("calibrated")) if existing else False
    is_calibrated = was_calibrated or event in ("calibrated", "gas_calibrated") or (sensors.get("rs_base") is not None)

    alert_level = int(alert.get("level") or 0)
    episode = alert.get("episode")
    last_ep = existing.get("last_alert_episode") if existing else None
    last_alert_at = existing.get("last_alert_at") if existing else None
    last_alert_text = existing.get("last_alert_text") if existing else None

    if alert.get("notify") or (alert_level > 0 and episode and episode != last_ep):
        last_ep = episode or f"ep_{int(now_ts)}"
        last_alert_at = now_iso()
        last_alert_text = alert.get("text") or "Sudden environmental change detected"

    app_sel = existing.get("app_selected_crop") if existing else None
    if event in ("profile_changed", "set_profile") or control.get("last_src") == "MANUAL":
        app_sel = None

    doc = {
        "id": dev_id,
        "name": payload.get("name") or dev_id,
        "fw": payload.get("fw"),
        "last_event": event,
        "last_seen_ts": now_ts,
        "last_seen_at": now_iso(),
        "calibrated": is_calibrated,
        "sensors": sensors,
        "profile": profile,
        "shelf": payload.get("shelf") or {},
        "alert": alert,
        "control": control,
        "net": payload.get("net") or {},
        "last_alert_episode": last_ep,
        "last_alert_at": last_alert_at,
        "last_alert_text": last_alert_text,
        "app_selected_crop": app_sel,
        "created_at": existing.get("created_at") if existing else now_iso(),
    }
    if existing:
        await db().update("hardware_devices", dev_id, doc)
    else:
        await db().insert("hardware_devices", doc)

    cmds_raw = await db().list("hardware_commands", {"device_id": dev_id, "status": "queued"}, 20)
    cmds_out = []
    for c in reversed(cmds_raw):
        if now_ts - float(c.get("created_ts") or 0) > 60:
            await db().update("hardware_commands", c["id"], {"status": "expired"})
            continue
        cmd_obj = {"cmd_id": c["id"], "cmd": c["cmd"]}
        if c.get("idx") is not None:
            cmd_obj["idx"] = c["idx"]
        if c.get("value") is not None:
            cmd_obj["value"] = c["value"]
        cmds_out.append(cmd_obj)
        await db().update("hardware_commands", c["id"], {"status": "sent", "sent_ts": now_ts})

    report = _build_device_report(doc)
    await hw.ws_hub.broadcast_app(dev_id, {"type": "report", "report": report})
    return {"ok": True, "app_online": hw.ws_hub.has_app_clients() or True, "commands": cmds_out}


@app.post("/api/v1/ingest")
async def hardware_ingest(
    request: Request,
    x_device_key: Optional[str] = Header(default=None),
    x_device_id: Optional[str] = Header(default=None),
):
    """ESP32 Cold-Chain telemetry ingest; returns queued app commands in response."""
    try:
        payload = await request.json()
    except Exception:
        raise HTTPException(422, "Invalid JSON payload")
    if not isinstance(payload, dict):
        raise HTTPException(422, "Payload must be a JSON object")

    key = x_device_key or payload.get("key")
    if not hw.verify_device_key(key):
        raise HTTPException(401, "Invalid X-Device-Key")

    dev_id = str(payload.get("id") or x_device_id or "").strip()
    if not dev_id:
        raise HTTPException(422, "Missing device id")

    return await _store_device_ingest(payload, dev_id)


@app.websocket("/ws/device")
async def hardware_ws_device(
    ws: WebSocket,
    id: str = Query(default=""),
    key: str = Query(default=""),
):
    """Real-time ESP32 WebSocket (/ws/device?id=...&key=...)."""
    dev_key = key or ws.headers.get("x-device-key", "")
    dev_id = (id or ws.headers.get("x-device-id", "")).strip()
    if not dev_id or not hw.verify_device_key(dev_key):
        await ws.close(code=4401)
        return

    await ws.accept()
    await hw.ws_hub.register_device(dev_id, ws)
    try:
        # Flush any queued commands immediately on connect
        pending = await db().list("hardware_commands", {"device_id": dev_id, "status": "queued"}, 20)
        now_ts = time.time()
        for c in reversed(pending):
            if now_ts - float(c.get("created_ts") or 0) <= 60:
                cmd_msg = {"type": "command", "cmd_id": c["id"], "cmd": c["cmd"]}
                if c.get("idx") is not None:
                    cmd_msg["idx"] = c["idx"]
                if c.get("value") is not None:
                    cmd_msg["value"] = c["value"]
                if await hw.ws_hub.send_to_device(dev_id, cmd_msg):
                    await db().update("hardware_commands", c["id"], {"status": "sent", "sent_ts": now_ts})

        while True:
            raw = await ws.receive_text()
            try:
                msg = json.loads(raw)
            except Exception:
                continue
            if not isinstance(msg, dict):
                continue
            mtype = msg.get("type")
            if mtype == "ping":
                await ws.send_text(json.dumps({"type": "pong", "ts": int(time.time())}))
            elif mtype == "ack" and msg.get("cmd_id"):
                await db().update("hardware_commands", msg["cmd_id"], {
                    "status": "acked" if msg.get("ok", True) else "failed",
                    "error": msg.get("error"),
                    "acked_at": now_iso(),
                })
            elif mtype in ("status", "hello") or "sensors" in msg:
                await _store_device_ingest(msg, str(msg.get("id") or dev_id))
    except WebSocketDisconnect:
        pass
    finally:
        await hw.ws_hub.unregister_device(dev_id, ws)


@app.websocket("/ws/app")
async def hardware_ws_app(
    ws: WebSocket,
    token: str = Query(default=""),
    device_id: Optional[str] = Query(default=None),
):
    """Real-time Mobile/Web WebSocket (/ws/app?token=<jwt>)."""
    if settings.AUTH_REQUIRED:
        payload = auth.decode_token(token) if token else None
        if not payload:
            await ws.close(code=4401)
            return

    await ws.accept()
    await hw.ws_hub.register_app(ws, device_id)
    try:
        devs = await db().list("hardware_devices", {}, 50)
        reports = [_build_device_report(d) for d in devs if not device_id or d["id"] == device_id]
        await ws.send_text(json.dumps({"type": "snapshot", "devices": reports}))
        while True:
            raw = await ws.receive_text()
            if raw == "ping":
                await ws.send_text(json.dumps({"type": "pong"}))
    except WebSocketDisconnect:
        pass
    finally:
        await hw.ws_hub.unregister_app(ws)


@app.post("/api/v1/devices/{device_id}/commands/{cmd_id}/ack")
async def hardware_command_ack(
    device_id: str,
    cmd_id: str,
    request: Request,
    x_device_key: Optional[str] = Header(default=None),
):
    try:
        body = await request.json()
    except Exception:
        body = {}
    key = x_device_key or (body.get("key") if isinstance(body, dict) else None)
    if not hw.verify_device_key(key):
        raise HTTPException(401, "Invalid X-Device-Key")
    cmd_doc = await db().get("hardware_commands", cmd_id)
    if not cmd_doc or cmd_doc.get("device_id") != device_id:
        return {"ok": True, "status": "unknown_cmd"}
    ok = bool(body.get("ok", True)) if isinstance(body, dict) else True
    err = body.get("error") if isinstance(body, dict) else None
    await db().update("hardware_commands", cmd_id, {
        "status": "acked" if ok else "failed",
        "error": err,
        "acked_at": now_iso(),
    })
    return {"ok": True}


@api.get("/hardware/devices")
async def list_hardware_devices():
    devs = await db().list("hardware_devices", {}, 50)
    return {
        "devices": [_build_device_report(d) for d in devs],
        "presets": hw.HARDWARE_PRESETS,
    }


@api.get("/hardware/devices/{device_id}/report")
async def get_hardware_report(device_id: str, crop: Optional[str] = Query(default=None)):
    dev = await db().get("hardware_devices", device_id)
    if not dev:
        raise HTTPException(404, "Hardware device not found")
    pending = await db().list("hardware_commands", {"device_id": device_id, "status": "queued"}, 10)
    report = _build_device_report(dev, crop_override=crop)
    report["pending_commands"] = len(pending)
    return report


@api.post("/hardware/devices/{device_id}/command")
async def send_hardware_command(device_id: str, body: DeviceCommandIn):
    cmd_name = body.cmd.strip().lower()
    allowed = {"set_profile", "calibrate", "mute", "screen", "new_batch", "reset_peaks"}
    if cmd_name not in allowed:
        raise HTTPException(422, f"Unsupported command '{cmd_name}'. Allowed: {sorted(allowed)}")

    dev = await db().get("hardware_devices", device_id)
    if not dev:
        raise HTTPException(404, "Hardware device not found")

    idx = body.idx
    if cmd_name == "set_profile":
        preset = hw.resolve_preset(body.crop if body.crop is not None else (idx if idx is not None else 0))
        idx = preset["idx"]
        await db().update("hardware_devices", device_id, {"app_selected_crop": preset["code"]})

    cmd_doc = {
        "id": new_id("cmd"),
        "device_id": device_id,
        "cmd": cmd_name,
        "idx": idx,
        "value": body.value,
        "status": "queued",
        "created_ts": time.time(),
        "created_at": now_iso(),
    }
    await db().insert("hardware_commands", cmd_doc)

    # Push immediately over WebSocket if device is connected
    ws_payload = {"type": "command", "cmd_id": cmd_doc["id"], "cmd": cmd_name}
    if idx is not None:
        ws_payload["idx"] = idx
    if body.value is not None:
        ws_payload["value"] = body.value
    if await hw.ws_hub.send_to_device(device_id, ws_payload):
        await db().update("hardware_commands", cmd_doc["id"], {"status": "sent", "sent_ts": time.time()})

    updated_dev = await db().get("hardware_devices", device_id)
    report = _build_device_report(updated_dev)
    await hw.ws_hub.broadcast_app(device_id, {"type": "report", "report": report})
    return {
        "queued": True,
        "command": cmd_doc,
        "report": report,
    }


@app.get("/mcp")
async def mcp_info():
    """MCP server metadata, transport info, and exposed tools catalog."""
    return {
        "server": "croplink-mcp",
        "version": "2.0.0",
        "protocol": "2024-11-05",
        "transport": "JSON-RPC 2.0 over HTTP (POST /mcp)",
        "tools": mcp_server.MCP_TOOLS,
        "resources": mcp_server.MCP_RESOURCES,
    }


@app.post("/mcp")
async def mcp_rpc(request: Request):
    """Execute Model Context Protocol (MCP) JSON-RPC 2.0 requests."""
    try:
        payload = await request.json()
    except Exception:
        return JSONResponse({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}}, status_code=400)
    return await mcp_server.handle_mcp_request(
        payload,
        forecaster=STATE["forecaster"],
        get_series_fn=get_series,
        db_fn=db,
        build_device_report_fn=_build_device_report,
    )


@app.get("/evals/summary")
async def evals_summary():
    """Structured ML, Hybrid RAG, and AI Guardrail evaluation metrics."""
    return evalmod.get_eval_summary(
        forecaster_metrics=STATE.get("forecaster_metrics"),
        grader_metrics=STATE.get("grader_metrics"),
        crop_grader_metrics=STATE.get("crop_grader_metrics"),
    )


app.include_router(public)
app.include_router(api)
