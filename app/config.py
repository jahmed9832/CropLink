import os
from dotenv import load_dotenv

load_dotenv()


def _env(name: str, default: str = "") -> str:
    return (os.getenv(name, default) or "").strip()


class Settings:
    ENVIRONMENT: str = _env("ENVIRONMENT", "development")
    MONGODB_URI: str = _env("MONGODB_URI", "")
    MONGODB_DB: str = _env("MONGODB_DB", "agrisphere")
    API_KEY: str = _env("API_KEY", "")
    JWT_SECRET: str = _env("JWT_SECRET", "dev-only-change-me")
    AUTH_REQUIRED: bool = _env("AUTH_REQUIRED", "true").lower() == "true"
    OPENWEATHER_API_KEY: str = _env("OPENWEATHER_API_KEY", "")
    GEMINI_API_KEY: str = _env("GEMINI_API_KEY", "")
    ANTHROPIC_API_KEY: str = _env("ANTHROPIC_API_KEY", "")
    VISION_MODEL: str = _env("VISION_MODEL", "")          # empty = provider default
    VISION_ENABLED: str = _env("VISION_ENABLED", "true")  # "false" forces the local model
    GEMINI_MODEL: str = _env("GEMINI_MODEL", "gemini-2.5-flash")
    BULKSMSBD_API_KEY: str = _env("BULKSMSBD_API_KEY", "")
    BULKSMSBD_SENDER_ID: str = _env("BULKSMSBD_SENDER_ID", "")
    BULKSMSBD_URL: str = _env("BULKSMSBD_URL", "https://bulksmsbd.net/api/smsapi")
    OTP_TTL_SECONDS: int = int(_env("OTP_TTL_SECONDS", "300") or "300")
    DEVICE_API_KEY: str = _env("DEVICE_API_KEY", "")
    ADMIN_PHONE: str = _env("ADMIN_PHONE", "")
    ADMIN_PASSWORD: str = _env("ADMIN_PASSWORD", "")
    SEED_DEMO: bool = _env("SEED_DEMO", "false").lower() == "true"
    ALLOW_DEMO_SEED: bool = _env("ALLOW_DEMO_SEED", "false").lower() == "true"
    DEMO_PASSWORD: str = _env("DEMO_PASSWORD", "")
    ALLOW_SYNTHETIC_DATA: bool = _env("ALLOW_SYNTHETIC_DATA", "false").lower() == "true"
    DEFAULT_LANG: str = _env("DEFAULT_LANG", "bn")
    ALLOWED_ORIGINS: list = [o.strip() for o in _env("ALLOWED_ORIGINS", "*").split(",") if o.strip()]
    MODELS_DIR: str = _env("MODELS_DIR", os.path.join(os.path.dirname(os.path.dirname(__file__)), "models"))
    DATA_DIR: str = _env("DATA_DIR", os.path.join(os.path.dirname(os.path.dirname(__file__)), "data"))


settings = Settings()
