"""Tests for CropLink FastAPI MCP JSON-RPC 2.0 Server (/mcp)."""


def test_mcp_info_catalog(client):
    r = client.get("/mcp")
    assert r.status_code == 200
    body = r.json()
    assert body["server"] == "croplink-mcp"
    tool_names = [t["name"] for t in body["tools"]]
    assert set(tool_names) == {
        "get_crop_forecast",
        "calculate_net_profit",
        "get_cold_chain_status",
        "get_weather_advisory",
    }


def test_mcp_initialize_and_lists(client):
    init_res = client.post("/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "initialize"}).json()
    assert init_res["result"]["serverInfo"]["name"] == "croplink-mcp"

    tools_res = client.post("/mcp", json={"jsonrpc": "2.0", "id": 2, "method": "tools/list"}).json()
    assert len(tools_res["result"]["tools"]) == 4

    res_list = client.post("/mcp", json={"jsonrpc": "2.0", "id": 3, "method": "resources/list"}).json()
    assert res_list["result"]["resources"][0]["uri"] == "croplink://knowledge-base"

    kb_res = client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 4, "method": "resources/read", "params": {"uri": "croplink://knowledge-base"}},
    ).json()
    assert "contents" in kb_res["result"]
    assert "Q10" in kb_res["result"]["contents"][0]["text"]


def test_mcp_tool_calls_forecast_profit_coldchain_weather(client):
    fc_res = client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 10,
            "method": "tools/call",
            "params": {"name": "get_crop_forecast", "arguments": {"crop": "chili", "market": "National"}},
        },
    ).json()
    assert "result" in fc_res, fc_res
    assert fc_res["result"]["structuredContent"]["crop"] == "chili"
    assert "h7" in fc_res["result"]["structuredContent"]

    np_res = client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 11,
            "method": "tools/call",
            "params": {"name": "calculate_net_profit", "arguments": {"crop": "chickpea", "quantity_kg": 300, "grade": "A"}},
        },
    ).json()
    assert "result" in np_res, np_res
    assert "recommended" in np_res["result"]["structuredContent"]

    cc_res = client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 12,
            "method": "tools/call",
            "params": {"name": "get_cold_chain_status", "arguments": {"crop": "VEG"}},
        },
    ).json()
    assert "result" in cc_res, cc_res
    assert "shelf_life" in cc_res["result"]["structuredContent"]

    wx_res = client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 13,
            "method": "tools/call",
            "params": {"name": "get_weather_advisory", "arguments": {"district": "Dhaka"}},
        },
    ).json()
    assert "result" in wx_res, wx_res
    assert "temperature_c" in wx_res["result"]["structuredContent"]


def test_mcp_unknown_method_and_tool_return_jsonrpc_error(client):
    err1 = client.post("/mcp", json={"jsonrpc": "2.0", "id": 99, "method": "nonexistent/method"}).json()
    assert err1["error"]["code"] == -32601

    err2 = client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 100, "method": "tools/call", "params": {"name": "bad_tool", "arguments": {}}},
    ).json()
    assert err2["error"]["code"] == -32601
