"""Model Context Protocol (MCP) JSON-RPC 2.0 Server for CropLink."""
from __future__ import annotations

import json
from typing import Any, Awaitable, Callable

from .engine import netprofit, rag
from . import hardware as hw
from . import weather as wx

MCP_TOOLS = [
    {
        "name": "get_crop_forecast",
        "description": "Get 7-day and 14-day wholesale price forecast (BDT/kg) with Q10-Q90 confidence bounds from the AgriPriceBD Ridge model.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "crop": {"type": "string", "description": "Crop name (e.g. chickpea, chili, cucumber, garlic, sweet_pumpkin, tomato, potato)"},
                "market": {"type": "string", "description": "Market name (default: National)", "default": "National"},
            },
            "required": ["crop"],
        },
    },
    {
        "name": "calculate_net_profit",
        "description": "Compare Sell Now vs Hold 7 Days vs Buyer Offer net profit in BDT after transport, storage, and spoilage loss.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "crop": {"type": "string", "description": "Crop name"},
                "quantity_kg": {"type": "number", "description": "Harvest quantity in kg"},
                "grade": {"type": "string", "enum": ["A", "B", "C"], "default": "B"},
                "buyer_offer_bdt": {"type": "number", "description": "Optional buyer offer price per kg in BDT"},
            },
            "required": ["crop", "quantity_kg"],
        },
    },
    {
        "name": "get_cold_chain_status",
        "description": "Read latest ESP32 IoT cold-chain sensor telemetry (temperature, humidity, NH3 gas) and Q10 remaining shelf-life report.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "device_id": {"type": "string", "description": "Optional ESP32 device ID (defaults to latest active device)"},
                "crop": {"type": "string", "enum": ["VEG", "FRUIT", "MILK", "GRAIN"], "description": "Optional crop preset override"},
            },
        },
    },
    {
        "name": "get_weather_advisory",
        "description": "Get live district weather (temperature, humidity, rain risk) from OpenWeatherMap / Open-Meteo / MET Norway.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "district": {"type": "string", "description": "Bangladesh district name (default: Dhaka)", "default": "Dhaka"},
            },
        },
    },
]

MCP_RESOURCES = [
    {
        "uri": "croplink://knowledge-base",
        "name": "CropLink Agricultural & Cold-Chain Knowledge Base",
        "mimeType": "application/json",
    },
]


def _rpc_result(req_id: Any, result: dict) -> dict:
    return {"jsonrpc": "2.0", "id": req_id, "result": result}


def _rpc_error(req_id: Any, code: int, message: str) -> dict:
    return {"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}}


async def handle_mcp_request(
    payload: dict,
    *,
    forecaster: Any,
    get_series_fn: Callable[[str, str], Awaitable[list]],
    db_fn: Callable[[], Any],
    build_device_report_fn: Callable[[dict, str | None], dict],
) -> dict:
    """Handle a single MCP JSON-RPC 2.0 request."""
    req_id = payload.get("id")
    method = payload.get("method")
    params = payload.get("params") or {}

    if method == "initialize":
        return _rpc_result(
            req_id,
            {
                "protocolVersion": "2024-11-05",
                "serverInfo": {"name": "croplink-mcp", "version": "2.0.0"},
                "capabilities": {"tools": {}, "resources": {}},
            },
        )

    if method == "tools/list":
        return _rpc_result(req_id, {"tools": MCP_TOOLS})

    if method == "resources/list":
        return _rpc_result(req_id, {"resources": MCP_RESOURCES})

    if method == "resources/read":
        uri = params.get("uri")
        if uri == "croplink://knowledge-base":
            return _rpc_result(
                req_id,
                {
                    "contents": [
                        {
                            "uri": uri,
                            "mimeType": "application/json",
                            "text": json.dumps(rag.KNOWLEDGE_CHUNKS, ensure_ascii=False),
                        }
                    ]
                },
            )
        return _rpc_error(req_id, -32602, f"Unknown resource URI: {uri}")

    if method == "tools/call":
        name = params.get("name")
        args = params.get("arguments") or {}
        try:
            if name == "get_crop_forecast":
                crop = str(args.get("crop") or "").strip().lower()
                market = str(args.get("market") or "National").strip() or "National"
                if not crop:
                    return _rpc_error(req_id, -32602, "Missing required argument: crop")
                series = await get_series_fn(crop, market)
                fc = {"crop": crop, "market": market, **forecaster.forecast(crop, market, series)}
                return _rpc_result(
                    req_id,
                    {
                        "content": [{"type": "text", "text": json.dumps(fc, ensure_ascii=False)}],
                        "structuredContent": fc,
                    },
                )

            if name == "calculate_net_profit":
                crop = str(args.get("crop") or "").strip().lower()
                qty = float(args.get("quantity_kg") or 0)
                grade = str(args.get("grade") or "B").upper()
                if not crop or qty <= 0:
                    return _rpc_error(req_id, -32602, "Valid crop and quantity_kg > 0 are required")
                series = await get_series_fn(crop, "National")
                fc = forecaster.forecast(crop, "National", series)
                offers = []
                if args.get("buyer_offer_bdt") is not None:
                    offers.append({"price_per_kg": float(args["buyer_offer_bdt"]), "distance_km": 20, "label": "Buyer Offer"})
                dec = netprofit.decide(crop, qty, grade, fc["current_price"], fc, offers=offers or None)
                return _rpc_result(
                    req_id,
                    {
                        "content": [{"type": "text", "text": json.dumps(dec, ensure_ascii=False)}],
                        "structuredContent": dec,
                    },
                )

            if name == "get_cold_chain_status":
                dev_id = args.get("device_id")
                crop_ov = args.get("crop")
                if dev_id:
                    dev = await db_fn().get("hardware_devices", str(dev_id))
                    if not dev:
                        return _rpc_error(req_id, -32602, f"Device not found: {dev_id}")
                    report = build_device_report_fn(dev, crop_ov)
                else:
                    devs = await db_fn().list("hardware_devices", {}, 20)
                    if devs:
                        devs.sort(key=lambda d: d.get("last_seen_ts", 0), reverse=True)
                        report = build_device_report_fn(devs[0], crop_ov)
                    else:
                        preset = hw.resolve_preset(crop_ov or "VEG")
                        report = {
                            "device_id": "simulator-default",
                            "online": False,
                            "crop": preset,
                            "shelf_life": hw.estimate_shelf_life(26.0, 70.0, preset["code"]),
                            "note": "No live ESP32 device connected yet; returning baseline Q10 estimate.",
                        }
                return _rpc_result(
                    req_id,
                    {
                        "content": [{"type": "text", "text": json.dumps(report, ensure_ascii=False)}],
                        "structuredContent": report,
                    },
                )

            if name == "get_weather_advisory":
                district = str(args.get("district") or "Dhaka").strip() or "Dhaka"
                data = await wx.get_weather(district)
                return _rpc_result(
                    req_id,
                    {
                        "content": [{"type": "text", "text": json.dumps(data, ensure_ascii=False)}],
                        "structuredContent": data,
                    },
                )

            return _rpc_error(req_id, -32601, f"Unknown MCP tool: {name}")
        except Exception as exc:
            return _rpc_error(req_id, -32000, str(exc))

    return _rpc_error(req_id, -32601, f"Method not found: {method}")
