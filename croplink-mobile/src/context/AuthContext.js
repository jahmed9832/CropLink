import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { AppState } from 'react-native';
import api from '../api/agrisphereApi';
import { TRANSLATIONS } from '../constants/translations';

const AuthContext = createContext(null);
const MIN_SPLASH_MS = 1100;

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [booting, setBooting] = useState(true);
  const [bootStatus, setBootStatus] = useState('checking'); // 'checking' | 'waking' | 'ready' | 'offline'
  const [lang, setLang] = useState('bn');
  const [serverStatus, setServerStatus] = useState('waking'); // 'waking' | 'active' | 'offline'
  const [serverUrl, setServerUrl] = useState(api.baseUrl);

  const runBootSequence = useCallback(async (force = false) => {
    const startMs = Date.now();
    setBootStatus('waking');
    setServerStatus('waking');
    const ok = await api.wakeUpServer((st) => {
      setServerStatus(st);
      if (st === 'active') setBootStatus('ready');
      else if (st === 'offline') setBootStatus('offline');
      else setBootStatus('waking');
    }, { force });

    if (ok) {
      setBootStatus('ready');
      const remaining = Math.max(450, MIN_SPLASH_MS - (Date.now() - startMs));
      setTimeout(() => {
        setBooting(false);
      }, remaining);
    }
    return ok;
  }, []);

  useEffect(() => {
    let mounted = true;
    async function loadInitialData() {
      await api.init();
      if (!mounted) return;
      setLang(api.lang);
      setServerUrl(api.baseUrl);

      const savedUser = await api.getSavedUser();
      if (!mounted) return;
      if (savedUser) {
        setUser(savedUser);
      }

      // Hold the branded logo splash screen while verifying/waking backend
      await runBootSequence(false);
    }

    loadInitialData();
    return () => {
      mounted = false;
    };
  }, [runBootSequence]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        api.wakeUpServer(setServerStatus, { force: true });
      }
    });
    return () => sub.remove();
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
