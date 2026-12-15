import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { AppState } from 'react-native';
import api from '../api/agrisphereApi';
import { TRANSLATIONS } from '../constants/translations';

const AuthContext = createContext(null);
const SPLASH_DURATION_MS = 1500;

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [booting, setBooting] = useState(true);
  const [bootStatus, setBootStatus] = useState('checking'); // 'checking' | 'waking' | 'ready' | 'offline'
  const [lang, setLang] = useState('bn');
  const [serverStatus, setServerStatus] = useState('waking'); // 'waking' | 'active' | 'offline'
  const [serverUrl, setServerUrl] = useState(api.baseUrl);

  const runBootSequence = useCallback(async (force = false) => {
    setBootStatus('waking');
    setServerStatus('waking');
    const ok = await api.wakeUpServer((st) => {
      setServerStatus(st);
      setServerUrl(api.baseUrl);
      if (st === 'active') setBootStatus('ready');
      else if (st === 'offline') setBootStatus('offline');
      else setBootStatus('waking');
    }, { force });

    if (ok) {
      setBootStatus('ready');
    }
    return ok;
  }, []);

  useEffect(() => {
    let mounted = true;
    let bootTimer = null;

    async function loadInitialData() {
      const startMs = Date.now();
      await api.init();
      if (!mounted) return;
      setLang(api.lang);
      setServerUrl(api.baseUrl);

      const savedUser = await api.getSavedUser();
      if (!mounted) return;
      if (savedUser && savedUser.token) {
        setUser(savedUser);
        // Verify/refresh profile in background without blocking the 1.5s splash
        api.request('/auth/me').then((me) => {
          if (!mounted || !me) return;
          if (me.profile) {
            setUser((prev) => (prev ? { ...prev, profile: me.profile } : prev));
          }
        }).catch((err) => {
          if (mounted && err?.status === 401) {
            api.logout().then(() => {
              if (mounted) setUser(null);
            });
          }
        });
      }

      // Ping backend in background (kept warm 24/7 by UptimeRobot)
      runBootSequence(false);

      // Show branded logo loading screen for 1.5s, then open Dashboard (if logged in) or Login
      const remaining = Math.max(0, SPLASH_DURATION_MS - (Date.now() - startMs));
      bootTimer = setTimeout(() => {
        if (mounted) setBooting(false);
      }, remaining);
    }

    loadInitialData();
    return () => {
      mounted = false;
      if (bootTimer) clearTimeout(bootTimer);
    };
  }, [runBootSequence]);

  useEffect(() => {
    const syncStatus = (st) => {
      setServerStatus(st);
      setServerUrl(api.baseUrl);
    };
    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        api.wakeUpServer(syncStatus, { force: true, maxAttempts: 1 });
      }
    });
    const heartbeat = setInterval(() => {
      api.wakeUpServer(syncStatus, { force: true, maxAttempts: 1 });
    }, 20000);
    return () => {
      sub.remove();
      clearInterval(heartbeat);
    };
  }, []);

  const toggleLanguage = () => {
    const newLang = lang === 'bn' ? 'en' : 'bn';
    setLang(newLang);
    api.setLang(newLang);
  };

  const login = async (phone, password) => {
    const result = await api.login({ phone, password });
    setUser(result);
    setServerStatus('active');
    return result;
  };

  const register = async (userData) => {
    const result = await api.register(userData);
    setUser(result);
    setServerStatus('active');
    return result;
  };

  const logout = async () => {
    await api.logout();
    setUser(null);
  };

  const switchServerUrl = async (newUrl) => {
    setServerStatus('waking');
    setBootStatus('waking');
    await api.setServerUrl(newUrl);
    setServerUrl(api.baseUrl);
    return runBootSequence(true);
  };

  const skipSplash = () => setBooting(false);
  const retryWake = () => runBootSequence(true);

  const t = TRANSLATIONS[lang] || TRANSLATIONS.bn;

  return (
    <AuthContext.Provider
      value={{
        user,
        booting,
        bootStatus,
        skipSplash,
        retryWake,
        lang,
        t,
        serverStatus,
        serverUrl,
        switchServerUrl,
        toggleLanguage,
        login,
        register,
        logout,
        refreshServerStatus: () => api.wakeUpServer(setServerStatus, { force: true }),
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => useContext(AuthContext);
