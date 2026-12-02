import { useEffect, useState } from 'react';
import {
  Activity,
  Calculator,
  CloudSun,
  LogOut,
  MessageSquare,
  Package,
  RefreshCw,
  Send,
  TrendingUp,
} from 'lucide-react';
import { Link, navigate } from '../router.jsx';
import { ROUTES } from '../config.js';
import Logo from '../components/Logo.jsx';
import { getSession, logout, wakeServer, webApi } from '../api/auth.js';

const CROPS = ['tomato', 'potato', 'onion', 'brinjal', 'chili', 'cabbage', 'rice'];
const MARKETS = ['Dhaka', 'Chattogram', 'Rajshahi', 'Bogura', 'Khulna'];
const GRADES = ['A', 'B', 'C'];

export default function DashboardPage() {
  const [session, setSession] = useState(() => getSession());
  const [lang, setLang] = useState('en');
  const [tab, setTab] = useState('overview');
  const [serverOk, setServerOk] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  // Overview state
  const [prices, setPrices] = useState([]);
  const [weather, setWeather] = useState(null);
  const [roleDash, setRoleDash] = useState(null);

  // Decision state
  const [decCrop, setDecCrop] = useState('tomato');
  const [decQty, setDecQty] = useState('500');
  const [decGrade, setDecGrade] = useState('A');
  const [decMarket, setDecMarket] = useState('Dhaka');
  const [decResult, setDecResult] = useState(null);
  const [decLoading, setDecLoading] = useState(false);

  // Forecast state
  const [fcCrop, setFcCrop] = useState('tomato');
  const [fcMarket, setFcMarket] = useState('Dhaka');
  const [forecast, setForecast] = useState(null);

  // Assistant state
  const [messages, setMessages] = useState([
    {
      sender: 'bot',
      text: 'Hello! Ask me about crop prices, selling decisions, or farming tips in English, Bangla, or Banglish.',
    },
  ]);
  const [chatInput, setChatInput] = useState('');
  const [chatBusy, setChatBusy] = useState(false);

  // Marketplace state
  const [lots, setLots] = useState([]);
  const [demands, setDemands] = useState([]);
  const [orders, setOrders] = useState([]);
  const [poolPlan, setPoolPlan] = useState(null);

  useEffect(() => {
    if (!session) {
      navigate(ROUTES.login);
    }
  }, [session]);

  const loadAll = async () => {
    if (!session) return;
    setBusy(true);
    setErr('');
    try {
      const w = await wakeServer();
      setServerOk(w.ok);
      const loc = session.profile?.location || 'Dhaka';
      const [pRes, wxRes, dashRes, lotsRes, demRes, ordRes] = await Promise.all([
        webApi.getTodayPrices('', lang).catch(() => null),
        webApi.getWeather(loc, lang).catch(() => null),
        session.role === 'buyer'
          ? webApi.getBuyerDashboard(session.userId, lang).catch(() => null)
          : session.role === 'farmer'
            ? webApi.getFarmerDashboard(session.userId, lang).catch(() => null)
            : Promise.resolve(null),
        webApi.getLots(lang).catch(() => []),
        webApi.getDemands(lang).catch(() => []),
        webApi.getOrders(lang).catch(() => []),
      ]);
      if (pRes?.prices) setPrices(pRes.prices);
      if (wxRes) setWeather(wxRes);
      if (dashRes) setRoleDash(dashRes);
      if (Array.isArray(lotsRes)) setLots(lotsRes);
      if (Array.isArray(demRes)) setDemands(demRes);
      if (Array.isArray(ordRes)) setOrders(ordRes);
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lang, session?.userId]);

  useEffect(() => {
    if (!session) return;
    webApi.getForecast(fcCrop, fcMarket, lang).then(setForecast).catch(() => setForecast(null));
  }, [fcCrop, fcMarket, lang, session]);

  if (!session) return null;

  const runDecision = async (e) => {
    e.preventDefault();
    setDecLoading(true);
    setErr('');
    try {
      const res = await webApi.decide(
        {
          crop: decCrop,
          quantity_kg: Number(decQty) || 500,
          grade: decGrade,
          market: decMarket,
        },
        lang,
      );
      setDecResult(res);
    } catch (ex) {
      setErr(ex.message);
    } finally {
      setDecLoading(false);
    }
  };

  const sendChat = async (e) => {
    e.preventDefault();
    const txt = chatInput.trim();
    if (!txt || chatBusy) return;
    setChatInput('');
    setMessages((prev) => [...prev, { sender: 'user', text: txt }]);
    setChatBusy(true);
    try {
      const res = await webApi.askAssistant(txt, decMarket, lang);
      setMessages((prev) => [...prev, { sender: 'bot', text: res.reply || 'No response.' }]);
    } catch (ex) {
      setMessages((prev) => [...prev, { sender: 'bot', text: ex.message }]);
    } finally {
      setChatBusy(false);
    }
  };

  const runPool = async (demandId) => {
    setErr('');
    try {
      const res = await webApi.createPoolPlan(demandId, lang);
      setPoolPlan(res);
    } catch (ex) {
      setErr(ex.message);
    }
  };

  const displayName = session.profile?.name || (session.role === 'buyer' ? 'Buyer' : 'Farmer');
  const displayLoc = session.profile?.location || 'Dhaka';

  return (
    <div className="wapp">
      <header className="wapp__top">
        <div className="wrap wapp__top-inner">
          <Link to={ROUTES.home} aria-label="CropLink Home">
            <Logo />
          </Link>
          <div className="wapp__meta">
            <span className={`wapp__pill ${serverOk ? 'is-ok' : ''}`}>
              <i /> {serverOk ? 'Backend Live' : serverOk === false ? 'Backend Offline' : 'Connecting...'}
            </span>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => setLang((l) => (l === 'en' ? 'bn' : 'en'))}
            >
              {lang === 'en' ? 'বাংলা' : 'EN'}
            </button>
            <button type="button" className="btn btn--ghost btn--sm" onClick={loadAll} disabled={busy}>
              <RefreshCw size={14} /> Refresh
            </button>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => {
                logout();
                setSession(null);
                navigate(ROUTES.login);
              }}
            >
              <LogOut size={14} /> Sign Out
            </button>
          </div>
        </div>
      </header>

      <main className="wrap wapp__main">
        <section className="wapp__hero">
          <div>
            <p className="eyebrow" style={{ marginBottom: '0.4rem' }}>
              {session.role.toUpperCase()} WORKSPACE · {displayLoc}
            </p>
            <h1 className="wapp__title">Welcome back, {displayName}.</h1>
          </div>
          {weather && (
            <div className="wapp__wx">
              <CloudSun size={20} color="#c8f169" />
              <div>
                <strong>{Math.round(weather.temperature_c)}°C</strong>
                <span>
                  {displayLoc} · Humidity {weather.humidity ?? 65}%
                </span>
              </div>
            </div>
          )}
        </section>

        <nav className="wapp__tabs" aria-label="Workspace tools">
          {[
            { id: 'overview', label: 'Overview & Prices', icon: Activity },
            { id: 'decision', label: 'Net-Profit AI', icon: Calculator },
            { id: 'forecast', label: 'Forecast', icon: TrendingUp },
            { id: 'assistant', label: 'AI Assistant', icon: MessageSquare },
            { id: 'market', label: 'Lots & Pooling', icon: Package },
          ].map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                className={`wapp__tab ${tab === item.id ? 'is-on' : ''}`}
                onClick={() => setTab(item.id)}
              >
                <Icon size={15} /> {item.label}
              </button>
            );
          })}
        </nav>

        {err && <p className="auth__error" style={{ marginBottom: 16 }}>{err}</p>}

        {tab === 'overview' && (
          <div className="wapp__grid">
            <div className="wapp__card">
              <h2>Account Summary</h2>
              <div className="wapp__kpis">
                {session.role === 'buyer' ? (
                  <>
                    <div>
                      <span>Open Demands</span>
                      <strong>{roleDash?.demands_by_status?.open ?? demands.length}</strong>
                    </div>
                    <div>
                      <span>Reliability</span>
                      <strong>
                        {roleDash?.reliability?.score != null ? `${roleDash.reliability.score}%` : 'New'}
                      </strong>
                    </div>
                    <div>
                      <span>Orders</span>
                      <strong>{orders.length}</strong>
                    </div>
                  </>
                ) : (
                  <>
                    <div>
                      <span>Open Lots</span>
                      <strong>{roleDash?.lots_by_status?.open ?? 0}</strong>
                    </div>
                    <div>
                      <span>Active Orders</span>
                      <strong>{roleDash?.active_orders?.length ?? 0}</strong>
                    </div>
                    <div>
                      <span>Completed Sales</span>
                      <strong>৳{roleDash?.gross_sales_completed ?? 0}</strong>
                    </div>
                  </>
                )}
              </div>
            </div>

            <div className="wapp__card">
              <h2>Today&apos;s Wholesale Market Prices (Dhaka)</h2>
              <div className="wapp__table">
                {prices.length === 0 ? (
                  <p className="auth__sub">{busy ? 'Loading live prices...' : 'No price rows available.'}</p>
                ) : (
                  prices.map((p) => (
                    <div key={`${p.crop}-${p.market}`} className="wapp__row">
                      <span>
                        <strong>{p.crop.toUpperCase()}</strong> · {p.market}
                      </span>
                      <span>
                        ৳{Number(p.price_bdt_kg ?? p.price).toFixed(1)}/kg{' '}
                        <em className={p.change_1d_pct >= 0 ? 'lime' : ''}>
                          {p.change_1d_pct >= 0 ? `+${p.change_1d_pct}%` : `${p.change_1d_pct}%`}
                        </em>
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        )}

        {tab === 'decision' && (
          <div className="wapp__grid">
            <form className="wapp__card wapp__form" onSubmit={runDecision}>
              <h2>Sell Now vs Wait Calculator</h2>
              <label>
                Crop
                <select value={decCrop} onChange={(e) => setDecCrop(e.target.value)}>
                  {CROPS.map((c) => (
                    <option key={c} value={c}>
                      {c.toUpperCase()}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Quantity (kg)
                <input type="number" min="1" value={decQty} onChange={(e) => setDecQty(e.target.value)} required />
              </label>
              <label>
                Grade
                <select value={decGrade} onChange={(e) => setDecGrade(e.target.value)}>
                  {GRADES.map((g) => (
                    <option key={g} value={g}>
                      Grade {g}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Target Market
                <select value={decMarket} onChange={(e) => setDecMarket(e.target.value)}>
                  {MARKETS.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </label>
              <button className="btn btn--lime" disabled={decLoading}>
                {decLoading ? 'Calculating...' : 'Calculate Net Profit'}
              </button>
            </form>

            <div className="wapp__card">
              <h2>Decision Breakdown</h2>
              {!decResult ? (
                <p className="auth__sub">Submit your crop details to compare net income across selling options.</p>
              ) : (
                <div className="wapp__dec">
                  <div className="wapp__rec">
                    <span>Recommended</span>
                    <strong>
                      {decResult.options?.find((o) => o.id === decResult.recommended)?.label || decResult.recommended}
                    </strong>
                    {decResult.uplift_vs_sell_now_pct > 0 && (
                      <em className="lime">+{decResult.uplift_vs_sell_now_pct}% uplift vs sell now</em>
                    )}
                  </div>
                  {decResult.options?.map((o) => (
                    <div key={o.id} className="wapp__opt">
                      <strong>{o.label}</strong>
                      <span>
                        Downside ৳{Math.round(o.net.downside)} · Base ৳{Math.round(o.net.base)} · Best ৳
                        {Math.round(o.net.best)}
                      </span>
                    </div>
                  ))}
                  {decResult.explanation?.map((line, i) => (
                    <p key={i} className="auth__sub">
                      • {line}
                    </p>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {tab === 'forecast' && (
          <div className="wapp__card">
            <div className="wapp__filters">
              <select value={fcCrop} onChange={(e) => setFcCrop(e.target.value)}>
                {CROPS.map((c) => (
                  <option key={c} value={c}>
                    {c.toUpperCase()}
                  </option>
                ))}
              </select>
              <select value={fcMarket} onChange={(e) => setFcMarket(e.target.value)}>
                {MARKETS.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </div>
            {forecast ? (
              <div className="wapp__kpis" style={{ marginTop: 18 }}>
                <div>
                  <span>Current Price</span>
                  <strong>৳{forecast.current_price.toFixed(1)}/kg</strong>
                </div>
                <div>
                  <span>7-Day Forecast</span>
                  <strong>
                    ৳{forecast.h7.base.toFixed(1)}{' '}
                    <small style={{ fontSize: '0.75rem', fontWeight: 500 }}>
                      ({forecast.h7.low.toFixed(0)}–{forecast.h7.high.toFixed(0)})
                    </small>
                  </strong>
                </div>
                <div>
                  <span>14-Day Forecast</span>
                  <strong>
                    ৳{forecast.h14.base.toFixed(1)}{' '}
                    <small style={{ fontSize: '0.75rem', fontWeight: 500 }}>
                      ({forecast.h14.low.toFixed(0)}–{forecast.h14.high.toFixed(0)})
                    </small>
                  </strong>
                </div>
              </div>
            ) : (
              <p className="auth__sub">Loading forecast...</p>
            )}
          </div>
        )}

        {tab === 'assistant' && (
          <div className="wapp__card">
            <h2>CropLink AI Assistant</h2>
            <div className="wapp__chat-log">
              {messages.map((m, i) => (
                <div key={i} className={`wapp__msg ${m.sender === 'user' ? 'is-user' : ''}`}>
                  {m.text}
                </div>
              ))}
            </div>
            <form className="wapp__chat-bar" onSubmit={sendChat}>
              <input
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                placeholder="Ask in Bangla, Banglish, or English (e.g. tomator dam kemon thakbe?)"
              />
              <button className="btn btn--lime btn--sm" disabled={chatBusy}>
                <Send size={14} /> {chatBusy ? '...' : 'Send'}
              </button>
            </form>
          </div>
        )}

        {tab === 'market' && (
          <div className="wapp__grid">
            <div className="wapp__card">
              <h2>Open Buyer Demands ({demands.length})</h2>
              <div className="wapp__table">
                {demands.map((d) => (
                  <div key={d.id} className="wapp__row">
                    <div>
                      <strong>{d.buyer_name || d.crop}</strong>
                      <div className="auth__sub">
                        {d.crop.toUpperCase()} · {d.quantity_kg} kg · Grade {d.min_grade}+ · ৳{d.price_per_kg}/kg
                      </div>
                    </div>
                    <button type="button" className="btn btn--ghost btn--sm" onClick={() => runPool(d.id)}>
                      Pool Plan
                    </button>
                  </div>
                ))}
              </div>
              {poolPlan && (
                <div className="wapp__opt" style={{ marginTop: 14 }}>
                  <strong>
                    Pool Plan: {poolPlan.pooled_kg} / {poolPlan.required_kg} kg ({poolPlan.fill_rate_pct}%)
                  </strong>
                  <span>{poolPlan.allocations?.length || 0} farmer allocation(s) matched</span>
                </div>
              )}
            </div>

            <div className="wapp__card">
              <h2>
                Open Lots ({lots.length}) · Orders ({orders.length})
              </h2>
              <div className="wapp__table">
                {lots.slice(0, 6).map((l) => (
                  <div key={l.id} className="wapp__row">
                    <span>
                      <strong>{l.crop.toUpperCase()}</strong> · Grade {l.grade} · {l.location}
                    </span>
                    <span>
                      {l.quantity_kg} kg ({l.status})
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
