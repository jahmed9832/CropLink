import { useEffect, useState } from 'react';
import { Activity, ArrowLeft, Cpu, Database, ExternalLink, Play, ShieldCheck, Sparkles, Terminal } from 'lucide-react';
import { API_URL, ROUTES } from '../config.js';
import { Link } from '../router.jsx';
import Logo from '../components/Logo.jsx';

const FALLBACK_EVALS = {
  forecasting: {
    dataset: 'AgriPriceBD',
    split_protocol: 'chronological_70_15_15_with_embargo_gap',
    crops: ['chickpea', 'chili', 'cucumber', 'garlic', 'sweet_pumpkin'],
    horizon_7d: { model: 'ridge', mae_bdt: 8.52, rmse_bdt: 18.77, mape_pct: 11.84, n_test: 1305 },
    horizon_14d: { model: 'ridge', mae_bdt: 10.94, rmse_bdt: 20.56, mape_pct: 16.23, n_test: 1305 },
  },
  hybrid_rag: {
    retriever: 'BM25-TFIDF + Bilingual Keyword Tag Boost',
    corpus_chunks: 10,
    languages: ['bn', 'banglish', 'en'],
    grounded_citations: true,
  },
  guardrails: [
    { name: 'Prompt Injection & Jailbreak Filter', status: 'active', location: 'app/engine/rag.py' },
    { name: 'Deterministic Math Bypass (No LLM Hallucination on Prices/Profit)', status: 'active', location: 'app/main.py' },
    { name: 'Non-Produce & Crop-Mismatch Rejection', status: 'active', location: 'app/ml/crop_grader.py' },
    { name: 'No Silent Synthetic Price Fallback (NoRealPriceDataException)', status: 'active', location: 'app/ml/forecaster.py' },
    { name: 'Decompression Bomb Guard (Image.MAX_IMAGE_PIXELS)', status: 'active', location: 'app/main.py' },
    { name: 'JWT HS256 Algorithm Enforcement + PBKDF2-SHA256 (200k)', status: 'active', location: 'app/auth.py' },
    { name: 'Auth Rate Limiter + OTP 60s Cooldown & 5-Attempt Lockout', status: 'active', location: 'app/main.py' },
  ],
};

const cardStyle = {
  background: 'rgba(14, 28, 19, 0.85)',
  border: '1px solid rgba(200, 244, 100, 0.16)',
  borderRadius: '16px',
  padding: '22px',
};

export default function DocsPage() {
  const [health, setHealth] = useState(null);
  const [mcpInfo, setMcpInfo] = useState(null);
  const [evals, setEvals] = useState(FALLBACK_EVALS);
  const [rpcOut, setRpcOut] = useState('');
  const [rpcBusy, setRpcBusy] = useState(false);

  useEffect(() => {
    let active = true;
    Promise.allSettled([
      fetch(`${API_URL}/health`).then((r) => (r.ok ? r.json() : null)),
      fetch(`${API_URL}/mcp`).then((r) => (r.ok ? r.json() : null)),
      fetch(`${API_URL}/evals/summary`).then((r) => (r.ok ? r.json() : null)),
    ]).then(([hRes, mRes, eRes]) => {
      if (!active) return;
      if (hRes.status === 'fulfilled' && hRes.value) setHealth(hRes.value);
      if (mRes.status === 'fulfilled' && mRes.value) setMcpInfo(mRes.value);
      if (eRes.status === 'fulfilled' && eRes.value) setEvals(eRes.value);
    });
    return () => {
      active = false;
    };
  }, []);

  const runMcpTool = async (name, args) => {
    setRpcBusy(true);
    setRpcOut('Calling POST /mcp ...');
    try {
      const res = await fetch(`${API_URL}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: Date.now(),
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });
      const json = await res.json();
      setRpcOut(JSON.stringify(json, null, 2));
    } catch (err) {
      setRpcOut(`Error: ${err.message}`);
    } finally {
      setRpcBusy(false);
    }
  };

  const tools = mcpInfo?.tools || [
    { name: 'get_crop_forecast', description: '7d & 14d AgriPriceBD wholesale forecast with Q10-Q90 bounds' },
    { name: 'calculate_net_profit', description: 'Sell Now vs Hold 7 Days net profit after transport & spoilage' },
    { name: 'get_cold_chain_status', description: 'ESP32 DHT11 + MQ135 telemetry & Q10 shelf-life report' },
    { name: 'get_weather_advisory', description: 'Live district weather (OWM / Open-Meteo / MET Norway)' },
  ];

  return (
    <div style={{ minHeight: '100vh', background: '#07110b', color: '#eaf5ec', padding: '28px 20px 64px' }}>
      <div style={{ maxWidth: '1120px', margin: '0 auto' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '16px', marginBottom: '28px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
            <Link to={ROUTES.home} className="btn btn--ghost btn--sm" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
              <ArrowLeft size={16} /> Back
            </Link>
            <Logo />
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px' }}>
            <a href="https://agrisphere-backend-vb4o.onrender.com/docs" target="_blank" rel="noreferrer" className="btn btn--ghost btn--sm" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
              Swagger /docs <ExternalLink size={14} />
            </a>
            <a href="https://github.com/jahmed9832/CropLink/releases/latest/download/CropLink-latest.apk" className="btn btn--lime btn--sm">
              Download Latest APK
            </a>
          </div>
        </div>

        <div style={{ marginBottom: '28px' }}>
          <span style={{ display: 'inline-block', padding: '4px 12px', borderRadius: '999px', background: 'rgba(200,244,100,0.12)', color: '#c8f464', fontSize: '12px', fontWeight: 600, marginBottom: '10px' }}>
            LIVE TECHNICAL WHITEPAPER &amp; EVALUATION MODULE (/docs)
          </span>
          <h1 style={{ fontSize: 'clamp(1.8rem, 3.2vw, 2.6rem)', margin: '0 0 10px', lineHeight: 1.15 }}>
            CropLink Architecture, Evals, MCP &amp; Guardrails
          </h1>
          <p style={{ color: '#a7c0ae', maxWidth: '780px', margin: 0, lineHeight: 1.6 }}>
            Real-time technical documentation for evaluators: live backend health, AgriPriceBD ML benchmarks, Hybrid BM25-TFIDF RAG,
            Model Context Protocol (MCP) JSON-RPC 2.0 tools, ESP32 WebSocket cold-chain telemetry, and active safety guardrails.
          </p>
        </div>

        {/* Live Health Strip */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '14px', marginBottom: '24px' }}>
          <div style={cardStyle}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: '#c8f464', fontSize: '13px', fontWeight: 600 }}>
              <Activity size={16} /> Cloud Backend
            </div>
            <div style={{ fontSize: '1.25rem', fontWeight: 700, marginTop: '8px' }}>
              {health?.status === 'ok' ? 'Online (MongoDB OK)' : 'Checking / Waking...'}
            </div>
          </div>
          <div style={cardStyle}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: '#c8f464', fontSize: '13px', fontWeight: 600 }}>
              <Sparkles size={16} /> Vision &amp; SMS OTP
            </div>
            <div style={{ fontSize: '1.05rem', fontWeight: 600, marginTop: '8px' }}>
              {health ? `Vision: ${health.vision_grader?.enabled ? 'Gemini' : 'Local'} · OTP: ${health.sms_otp?.enabled ? 'BulkSMSBD' : 'Off'}` : 'Gemini 2.5 Flash + BulkSMSBD'}
            </div>
          </div>
          <div style={cardStyle}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: '#c8f464', fontSize: '13px', fontWeight: 600 }}>
              <Terminal size={16} /> MCP Server
            </div>
            <div style={{ fontSize: '1.05rem', fontWeight: 600, marginTop: '8px' }}>
              {mcpInfo ? `${mcpInfo.server} v${mcpInfo.version} (${tools.length} tools)` : `croplink-mcp (${tools.length} tools)`}
            </div>
          </div>
          <div style={cardStyle}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: '#c8f464', fontSize: '13px', fontWeight: 600 }}>
              <Database size={16} /> Hybrid RAG Corpus
            </div>
            <div style={{ fontSize: '1.05rem', fontWeight: 600, marginTop: '8px' }}>
              {evals.hybrid_rag?.corpus_chunks || 10} Domain Chunks (BN / EN)
            </div>
          </div>
        </div>

        {/* Evaluations & RAG */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: '18px', marginBottom: '24px' }}>
          <div style={cardStyle}>
            <h2 style={{ fontSize: '1.15rem', margin: '0 0 12px', color: '#c8f464' }}>1. ML Forecasting Benchmarks</h2>
            <p style={{ margin: '0 0 10px', fontSize: '14px', color: '#b8cbbd' }}>
              Dataset: <strong>{evals.forecasting?.dataset}</strong> · Split: <code>{evals.forecasting?.split_protocol}</code>
            </p>
            <div style={{ fontSize: '14px', lineHeight: 1.7 }}>
              <div>• <strong>7-Day Ridge:</strong> MAE <code>{evals.forecasting?.horizon_7d?.mae_bdt} BDT</code> · RMSE <code>{evals.forecasting?.horizon_7d?.rmse_bdt} BDT</code> · MAPE <code>{evals.forecasting?.horizon_7d?.mape_pct}%</code></div>
              <div>• <strong>14-Day Ridge:</strong> MAE <code>{evals.forecasting?.horizon_14d?.mae_bdt} BDT</code> · RMSE <code>{evals.forecasting?.horizon_14d?.rmse_bdt} BDT</code> · MAPE <code>{evals.forecasting?.horizon_14d?.mape_pct}%</code></div>
              <div>• <strong>Crops:</strong> {(evals.forecasting?.crops || []).join(', ')}</div>
            </div>
          </div>

          <div style={cardStyle}>
            <h2 style={{ fontSize: '1.15rem', margin: '0 0 12px', color: '#c8f464' }}>2. Hybrid RAG &amp; IoT Cold-Chain</h2>
            <div style={{ fontSize: '14px', lineHeight: 1.7, color: '#d7e6db' }}>
              <div>• <strong>Retriever:</strong> {evals.hybrid_rag?.retriever}</div>
              <div>• <strong>Citations:</strong> Grounded knowledge IDs returned in <code>/assistant/chat</code></div>
              <div>• <strong>ESP32 Telemetry:</strong> <code>WSS /ws/device</code> + <code>WSS /ws/app</code> (&lt;1s sync) + <code>POST /api/v1/ingest</code></div>
              <div>• <strong>Automated Tests:</strong> <code>pytest</code> regression suite covering ML, MCP, RAG, guardrails, OTP &amp; hardware</div>
            </div>
          </div>
        </div>

        {/* MCP Interactive Tester */}
        <div style={{ ...cardStyle, marginBottom: '24px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '12px' }}>
            <Cpu size={18} color="#c8f464" />
            <h2 style={{ fontSize: '1.15rem', margin: 0, color: '#c8f464' }}>3. Model Context Protocol (MCP) JSON-RPC 2.0 Tools</h2>
          </div>
          <p style={{ margin: '0 0 14px', fontSize: '14px', color: '#b8cbbd' }}>
            Endpoint: <code>POST /mcp</code> · Click a tool below to execute a live JSON-RPC 2.0 <code>tools/call</code> against the production backend.
          </p>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))', gap: '12px', marginBottom: '14px' }}>
            {tools.map((tool) => (
              <div key={tool.name} style={{ background: '#0b1810', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '12px', padding: '14px' }}>
                <div style={{ fontWeight: 700, fontSize: '14px', color: '#fff' }}>{tool.name}</div>
                <p style={{ fontSize: '12.5px', color: '#9eb6a5', margin: '6px 0 12px', lineHeight: 1.45 }}>{tool.description}</p>
                {tool.name === 'get_crop_forecast' && (
                  <button type="button" disabled={rpcBusy} onClick={() => runMcpTool('get_crop_forecast', { crop: 'chili', market: 'National' })} className="btn btn--lime btn--sm" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                    <Play size={12} /> Test Chili Forecast
                  </button>
                )}
                {tool.name === 'calculate_net_profit' && (
                  <button type="button" disabled={rpcBusy} onClick={() => runMcpTool('calculate_net_profit', { crop: 'chickpea', quantity_kg: 300, grade: 'A' })} className="btn btn--lime btn--sm" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                    <Play size={12} /> Test 300kg Chickpea
                  </button>
                )}
                {tool.name === 'get_cold_chain_status' && (
                  <button type="button" disabled={rpcBusy} onClick={() => runMcpTool('get_cold_chain_status', { crop: 'VEG' })} className="btn btn--lime btn--sm" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                    <Play size={12} /> Test Cold-Chain
                  </button>
                )}
                {tool.name === 'get_weather_advisory' && (
                  <button type="button" disabled={rpcBusy} onClick={() => runMcpTool('get_weather_advisory', { district: 'Dhaka' })} className="btn btn--lime btn--sm" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                    <Play size={12} /> Test Dhaka Weather
                  </button>
                )}
              </div>
            ))}
          </div>
          {rpcOut && (
            <pre style={{ background: '#040a06', border: '1px solid rgba(200,244,100,0.2)', borderRadius: '10px', padding: '14px', overflowX: 'auto', fontSize: '12px', color: '#c8f464', margin: 0 }}>
              {rpcOut}
            </pre>
          )}
        </div>

        {/* Security & Guardrails */}
        <div style={cardStyle}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '12px' }}>
            <ShieldCheck size={18} color="#c8f464" />
            <h2 style={{ fontSize: '1.15rem', margin: 0, color: '#c8f464' }}>4. Active AI &amp; Security Guardrails</h2>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '10px' }}>
            {(evals.guardrails || []).map((g) => (
              <div key={g.name} style={{ background: '#0b1810', borderRadius: '10px', padding: '12px', border: '1px solid rgba(255,255,255,0.07)' }}>
                <div style={{ fontSize: '13.5px', fontWeight: 600 }}>{g.name}</div>
                <div style={{ fontSize: '12px', color: '#9eb6a5', marginTop: '4px' }}>
                  Status: <span style={{ color: '#c8f464' }}>{g.status}</span> · <code>{g.location}</code>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
