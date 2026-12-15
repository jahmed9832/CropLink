import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  Calculator,
  CloudSun,
  LogOut,
  MessageSquare,
  Mic,
  MicOff,
  Package,
  Plus,
  RefreshCw,
  Send,
  TrendingUp,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { Link, navigate } from '../router.jsx';
import { ROUTES } from '../config.js';
import Logo from '../components/Logo.jsx';
import { getSession, logout, wakeServer, webApi } from '../api/auth.js';

const CROPS = [
  'chili',
  'chickpea',
  'cucumber',
  'garlic',
  'sweet_pumpkin',
  'tomato',
  'potato',
  'onion',
  'brinjal',
  'cabbage',
  'rice',
];
const MARKETS = ['National', 'Dhaka', 'Chattogram', 'Rajshahi', 'Bogura', 'Khulna'];
const GRADES = ['A', 'B', 'C'];

export default function DashboardPage() {
  const [session, setSession] = useState(() => getSession());
  const [lang, setLang] = useState('en');
  const [tab, setTab] = useState('overview');
  const [serverOk, setServerOk] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  // Overview state
  const [overviewMarket, setOverviewMarket] = useState('National');
  const [prices, setPrices] = useState([]);
  const [weather, setWeather] = useState(null);
  const [roleDash, setRoleDash] = useState(null);

  // Decision state
  const [decCrop, setDecCrop] = useState('chili');
  const [decQty, setDecQty] = useState('500');
  const [decGrade, setDecGrade] = useState('A');
  const [decMarket, setDecMarket] = useState('National');
  const [decResult, setDecResult] = useState(null);
  const [decLoading, setDecLoading] = useState(false);

  // Forecast state
  const [fcCrop, setFcCrop] = useState('chili');
  const [fcMarket, setFcMarket] = useState('National');
  const [forecast, setForecast] = useState(null);
  const [fcErr, setFcErr] = useState('');

  // Assistant + Voice state
  const [messages, setMessages] = useState([
    {
      sender: 'bot',
      text: 'Hello! Ask me about crop prices, selling decisions, or farming tips in English, Bangla, or Banglish.',
    },
  ]);
  const [chatInput, setChatInput] = useState('');
  const [chatBusy, setChatBusy] = useState(false);
  const [autoSpeak, setAutoSpeak] = useState(false);
  const [listening, setListening] = useState(false);
  const recogRef = useRef(null);
  const chatLogRef = useRef(null);

  // Marketplace state
  const [lots, setLots] = useState([]);
  const [demands, setDemands] = useState([]);
  const [orders, setOrders] = useState([]);
  const [poolPlan, setPoolPlan] = useState(null);
  const [postCrop, setPostCrop] = useState('chili');
  const [postQty, setPostQty] = useState('400');
  const [postGrade, setPostGrade] = useState('A');
  const [postPrice, setPostPrice] = useState('90');
  const [posting, setPosting] = useState(false);

  useEffect(() => {
    if (!session) {
      navigate(ROUTES.login);
    }
  }, [session]);

  useEffect(() => {
    return () => {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
      recogRef.current?.stop?.();
    };
  }, []);

  const speak = useCallback(
    (text) => {
      if (typeof window === 'undefined' || !('speechSynthesis' in window) || !text) return;
      const clean = String(text)
        .replace(/[*_`#>]/g, ' ')
        .replace(/৳/g, lang === 'bn' ? ' টাকা ' : ' taka ')
        .replace(/\s+/g, ' ')
        .trim();
      if (!clean) return;
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(clean);
      const hasBn = /[\u0980-\u09FF]/.test(clean);
      const voices = window.speechSynthesis.getVoices ? window.speechSynthesis.getVoices() : [];
      const matched = voices.find((v) =>
        hasBn
          ? (v.lang || '').toLowerCase().startsWith('bn')
          : (v.lang || '').toLowerCase().startsWith('en')
      );
      if (matched) {
        utter.voice = matched;
        utter.lang = matched.lang;
      } else {
        utter.lang = hasBn || lang === 'bn' ? 'bn-BD' : 'en-US';
      }
      utter.rate = 0.98;
      window.speechSynthesis.speak(utter);
    },
    [lang],
  );

  const formatLoc = (loc) => {
    if (!loc) return 'Dhaka';
    if (typeof loc === 'string') return loc;
    if (loc.district) return loc.district;
    if (loc.lat != null && loc.lon != null) return `${Number(loc.lat).toFixed(2)}, ${Number(loc.lon).toFixed(2)}`;
    return 'Dhaka';
  };

  const toLocationPayload = (loc) => {
    if (loc && typeof loc === 'object') {
      if (loc.lat != null && loc.lon != null) return { lat: loc.lat, lon: loc.lon, district: loc.district };
      if (loc.district) return { district: loc.district };
    }
    return { district: typeof loc === 'string' && loc.trim() ? loc.trim() : 'Dhaka' };
  };

  const loadAll = useCallback(async () => {
    if (!session) return;
    setBusy(true);
    setErr('');
    try {
      const w = await wakeServer();
      setServerOk(w.ok);
      const loc = formatLoc(session.profile?.location);
      const [pRes, wxRes, dashRes, lotsRes, demRes, ordRes] = await Promise.all([
        webApi.getTodayPrices(overviewMarket, lang).catch(() => null),
        webApi.getWeather(loc, lang).catch(() => null),
        session.role === 'buyer'
          ? webApi.getBuyerDashboard(session.userId, lang).catch(() => null)
          : session.role === 'farmer'
            ? webApi.getFarmerDashboard(session.userId, lang).catch(() => null)
            : session.role === 'admin'
              ? webApi.getAdminDashboard(lang).catch(() => null)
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
  }, [lang, session, overviewMarket]);

  useEffect(() => {
    loadAll();
    const timer = setInterval(loadAll, 30000);
    return () => clearInterval(timer);
  }, [loadAll]);

  useEffect(() => {
    if (!session) return;
    setFcErr('');
    webApi
      .getForecast(fcCrop, fcMarket, lang)
      .then((res) => setForecast(res))
      .catch((ex) => {
        setForecast(null);
        setFcErr(ex.message || 'Could not load forecast.');
      });
  }, [fcCrop, fcMarket, lang, session]);

  useEffect(() => {
    if (chatLogRef.current) {
      chatLogRef.current.scrollTop = chatLogRef.current.scrollHeight;
    }
  }, [messages, tab]);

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

  const sendMessageText = async (txt) => {
    const clean = (txt || '').trim();
    if (!clean || chatBusy) return;
    setChatInput('');
    setMessages((prev) => [...prev, { sender: 'user', text: clean }]);
    setChatBusy(true);
    try {
      const res = await webApi.askAssistant(clean, decMarket, lang);
      const reply = res.reply || 'No response.';
      setMessages((prev) => [...prev, { sender: 'bot', text: reply }]);
      if (autoSpeak) speak(reply);
    } catch (ex) {
      setMessages((prev) => [...prev, { sender: 'bot', text: ex.message }]);
    } finally {
      setChatBusy(false);
    }
  };

  const sendChat = async (e) => {
    e.preventDefault();
    await sendMessageText(chatInput);
  };

  const toggleVoiceMic = () => {
    if (typeof window === 'undefined') return;
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      setErr('Voice microphone input requires Chrome/Edge Web Speech API.');
      return;
    }
    if (listening) {
      recogRef.current?.stop?.();
      setListening(false);
      return;
    }
    const r = new SR();
    r.lang = lang === 'bn' ? 'bn-BD' : 'en-US';
    r.interimResults = false;
    r.maxAlternatives = 1;
    r.onresult = (ev) => {
      const transcript = ev.results?.[0]?.[0]?.transcript || '';
      setListening(false);
      if (transcript) {
        setChatInput(transcript);
        sendMessageText(transcript);
      }
    };
    r.onerror = (ev) => {
      setListening(false);
      if (ev?.error === 'not-allowed' || ev?.error === 'service-not-allowed') {
        setErr('Microphone permission denied. Allow mic access in browser settings to use voice input.');
      } else if (ev?.error === 'no-speech') {
        setErr('No speech detected. Please tap Voice and speak clearly.');
      } else if (ev?.error && ev.error !== 'aborted') {
        setErr(`Voice input error (${ev.error}). You can also type your message below.`);
      }
    };
    r.onend = () => setListening(false);
    recogRef.current = r;
    setListening(true);
    r.start();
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

  const handleCreatePost = async (e) => {
    e.preventDefault();
    setPosting(true);
    setErr('');
    try {
      const qty = Number(postQty) || 400;
      const locPayload = toLocationPayload(session.profile?.location);
      if (session.role === 'buyer') {
        await webApi.createDemand(
          {
            buyer_id: session.userId,
            crop: postCrop,
            quantity_kg: qty,
            min_quantity_kg: Math.min(qty, Math.max(1, Math.round(qty * 0.5))),
            min_grade: postGrade,
            price_per_kg: Number(postPrice) || 85,
            location: locPayload,
          },
          lang,
        );
      } else {
        await webApi.createLot(
          {
            farmer_id: session.userId,
            crop: postCrop,
            quantity_kg: qty,
            grade: postGrade,
            location: locPayload,
          },
          lang,
        );
      }
      await loadAll();
    } catch (ex) {
      setErr(ex.message);
    } finally {
      setPosting(false);
    }
  };

  const displayName = session.profile?.name || (session.role === 'buyer' ? 'Buyer' : session.role === 'admin' ? 'Admin' : 'Farmer');
  const displayLoc = formatLoc(session.profile?.location);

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
              {session.role.toUpperCase()} WORKSPACE · {displayLoc} · REAL-TIME SYNC
            </p>
            <h1 className="wapp__title">Welcome back, {displayName}.</h1>
          </div>
          {weather && weather.available !== false && weather.temperature_c != null && (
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
            { id: 'assistant', label: 'AI & Voice', icon: MessageSquare },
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
                {session.role === 'admin' ? (
                  <>
                    <div>
                      <span>Open Lots</span>
                      <strong>{roleDash?.lots_open ?? lots.length}</strong>
                    </div>
                    <div>
                      <span>Open Demands</span>
                      <strong>{roleDash?.demands_open ?? demands.length}</strong>
                    </div>
                    <div>
                      <span>Open Disputes</span>
                      <strong>{roleDash?.disputes_open?.length ?? 0}</strong>
                    </div>
                  </>
                ) : session.role === 'buyer' ? (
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
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
                <h2 style={{ margin: 0 }}>Today&apos;s Wholesale Market Prices</h2>
                <div className="wapp__filters">
                  <select value={overviewMarket} onChange={(e) => setOverviewMarket(e.target.value)} aria-label="Select market">
                    {MARKETS.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="wapp__table">
                {prices.length === 0 ? (
                  <p className="auth__sub">{busy ? 'Loading live prices...' : 'No price rows available.'}</p>
                ) : (
                  prices.map((p) => {
                    const chg = p.change_1d_pct;
                    return (
                      <div key={`${p.crop}-${p.market}`} className="wapp__row">
                        <span>
                          <strong>{p.crop.toUpperCase()}</strong> · {p.market}
                        </span>
                        <span>
                          ৳{Number(p.price_bdt_kg ?? p.price).toFixed(1)}/kg{' '}
                          {chg != null && (
                            <em className={chg >= 0 ? 'lime' : ''}>
                              {chg >= 0 ? `+${chg}%` : `${chg}%`}
                            </em>
                          )}
                        </span>
                      </div>
                    );
                  })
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
            {fcErr ? (
              <p className="auth__error" style={{ marginTop: 14 }}>{fcErr}</p>
            ) : forecast ? (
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
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, gap: 10, flexWrap: 'wrap' }}>
              <h2 style={{ margin: 0 }}>CropLink AI &amp; Voice Assistant</h2>
              <button
                type="button"
                className={`btn btn--sm ${autoSpeak ? 'btn--lime' : 'btn--ghost'}`}
                onClick={() => setAutoSpeak((v) => !v)}
              >
                {autoSpeak ? <Volume2 size={14} /> : <VolumeX size={14} />}
                {autoSpeak ? 'Auto-Speak ON' : 'Auto-Speak OFF'}
              </button>
            </div>
            <div className="wapp__chat-log" ref={chatLogRef}>
              {messages.map((m, i) => (
                <div key={i} className={`wapp__msg ${m.sender === 'user' ? 'is-user' : ''}`}>
                  <div>{m.text}</div>
                  {m.sender === 'bot' && (
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      style={{ marginTop: 6, padding: '4px 10px', fontSize: '0.74rem' }}
                      onClick={() => speak(m.text)}
                    >
                      <Volume2 size={12} /> Listen
                    </button>
                  )}
                </div>
              ))}
            </div>
            <form className="wapp__chat-bar" onSubmit={sendChat}>
              <button
                type="button"
                className={`btn btn--sm ${listening ? 'btn--lime' : 'btn--ghost'}`}
                onClick={toggleVoiceMic}
                aria-label="Voice input"
              >
                {listening ? <MicOff size={15} /> : <Mic size={15} />}
                {listening ? 'Listening...' : 'Voice'}
              </button>
              <input
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                placeholder="Ask or tap Voice (e.g. tomator dam kemon thakbe?)"
              />
              <button className="btn btn--lime btn--sm" disabled={chatBusy}>
                <Send size={14} /> {chatBusy ? '...' : 'Send'}
              </button>
            </form>
          </div>
        )}

        {tab === 'market' && (
          <div className="wapp__grid">
            {session.role !== 'admin' && (
              <form className="wapp__card wapp__form" onSubmit={handleCreatePost}>
                <h2>{session.role === 'buyer' ? 'Post Bulk Demand' : 'List Harvest Lot'}</h2>
                <label>
                  Crop
                  <select value={postCrop} onChange={(e) => setPostCrop(e.target.value)}>
                    {CROPS.map((c) => (
                      <option key={c} value={c}>
                        {c.toUpperCase()}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Quantity (kg)
                  <input type="number" min="1" value={postQty} onChange={(e) => setPostQty(e.target.value)} required />
                </label>
                <label>
                  Grade
                  <select value={postGrade} onChange={(e) => setPostGrade(e.target.value)}>
                    {GRADES.map((g) => (
                      <option key={g} value={g}>
                        Grade {g}
                      </option>
                    ))}
                  </select>
                </label>
                {session.role === 'buyer' && (
                  <label>
                    Offer Price (৳/kg)
                    <input type="number" min="1" value={postPrice} onChange={(e) => setPostPrice(e.target.value)} required />
                  </label>
                )}
                <button className="btn btn--lime btn--sm" disabled={posting}>
                  <Plus size={14} /> {posting ? 'Saving...' : session.role === 'buyer' ? 'Publish Demand' : 'List Lot'}
                </button>
              </form>
            )}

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
                      <strong>{l.crop.toUpperCase()}</strong> · Grade {l.grade} · {formatLoc(l.location)}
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
