import { useEffect, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { Link, navigate, useSearch } from '../router.jsx';
import { ROUTES } from '../config.js';
import Logo from '../components/Logo.jsx';
import { getSession, login, register, wakeServer } from '../api/auth.js';

export default function AuthPage({ mode }) {
  const isLogin = mode === 'login';
  const search = useSearch();
  const queryRole = new URLSearchParams(search).get('role');
  const [session, setSession] = useState(() => getSession());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [role, setRole] = useState(queryRole === 'buyer' ? 'buyer' : 'farmer');
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [serverState, setServerState] = useState('waking');

  useEffect(() => {
    if (queryRole === 'buyer' || queryRole === 'farmer') {
      setRole(queryRole);
    }
  }, [queryRole]);

  useEffect(() => {
    if (session) {
      navigate(ROUTES.dashboard);
    }
  }, [session]);

  useEffect(() => {
    let active = true;
    wakeServer().then((res) => {
      if (active) setServerState(res.ok ? 'active' : 'offline');
    });
    return () => {
      active = false;
    };
  }, []);

  const submit = async (e) => {
    e.preventDefault();
    if (busy) return;
    setError('');
    setBusy(true);
    const f = new FormData(e.currentTarget);
    try {
      const s = isLogin
        ? await login({ phone: phone.trim(), password })
        : await register({
            name: f.get('name').trim(),
            phone: phone.trim(),
            password,
            role,
            district: f.get('district').trim() || 'Dhaka',
          });
      setSession(s);
      navigate(ROUTES.dashboard);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const fillDemo = (type) => {
    setPhone(type === 'farmer' ? '01700000001' : '01700000002');
    setPassword('demo1234');
    setError('');
  };

  return (
    <div className="auth">
      <div className="auth__card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
          <Link to="/" className="auth__back">
            <ArrowLeft size={16} /> Back to CropLink
          </Link>
          <span className={`wapp__pill ${serverState === 'active' ? 'is-ok' : ''}`}>
            <i /> {serverState === 'active' ? 'Server Ready' : serverState === 'offline' ? 'Server Offline' : 'Waking Server...'}
          </span>
        </div>
        <Link to="/" style={{ textDecoration: 'none', color: 'inherit', display: 'inline-flex' }} aria-label="CropLink homepage">
          <Logo />
        </Link>

        <form onSubmit={submit} className="auth__form">
          <h1>{isLogin ? 'Welcome back.' : 'Join CropLink.'}</h1>
          <p className="auth__sub">{isLogin ? 'Log in with your phone number.' : 'Create a farmer or buyer account.'}</p>

          {!isLogin && (
            <>
              <div className="seg" role="radiogroup" aria-label="Account type">
                {['farmer', 'buyer'].map((r) => (
                  <button type="button" key={r} role="radio" aria-checked={role === r} className={role === r ? 'is-on' : ''} onClick={() => setRole(r)}>
                    {r === 'farmer' ? 'I’m a farmer' : 'I’m a buyer'}
                  </button>
                ))}
              </div>
              <label>
                Full name
                <input name="name" required autoComplete="name" />
              </label>
            </>
          )}
          <label>
            Phone number
            <input
              name="phone"
              type="tel"
              required
              minLength={6}
              autoComplete="tel"
              placeholder="01XXXXXXXXX"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
            />
          </label>
          <label>
            Password
            <input
              name="password"
              type="password"
              required
              minLength={6}
              autoComplete={isLogin ? 'current-password' : 'new-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>
          {!isLogin && (
            <label>
              District
              <input name="district" placeholder="Dhaka" autoComplete="address-level2" />
            </label>
          )}

          {error && (
            <p className="auth__error" role="alert">
              {error}
            </p>
          )}
          <button className="btn btn--lime btn--lg" disabled={busy}>
            {busy ? 'Please wait…' : isLogin ? 'Log In' : 'Create account'}
          </button>

          {isLogin && (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => fillDemo('farmer')}>
                Demo Farmer
              </button>
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => fillDemo('buyer')}>
                Demo Buyer
              </button>
            </div>
          )}

          <p className="auth__hint">First request wakes the cloud server if asleep (may take 30–40s).</p>
          <p className="auth__switch">
            {isLogin ? (
              <>
                New to CropLink? <Link to={ROUTES.register}>Get started</Link>
              </>
            ) : (
              <>
                Already have an account? <Link to={ROUTES.login}>Log in</Link>
              </>
            )}
          </p>
        </form>
      </div>
    </div>
  );
}
