import { API_URL } from '../config.js';

const KEY = 'croplink.session';
const TIMEOUT_MS = 65000;

let wakePromise = null;

export async function wakeServer() {
  if (wakePromise) return wakePromise;
  wakePromise = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(`${API_URL}/health`, { signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) return { ok: false };
      const data = await res.json();
      return { ok: data?.status === 'ok', data };
    } catch {
      clearTimeout(timer);
      return { ok: false };
    } finally {
      setTimeout(() => {
        wakePromise = null;
      }, 15000);
    }
  })();
  return wakePromise;
}

export async function apiRequest(path, { method = 'GET', body, lang = 'en', token } = {}) {
  const session = getSession();
  const authToken = token || session?.token;
  const headers = { 'Accept-Language': lang };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (authToken) {
    headers.Authorization = `Bearer ${authToken}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  let res;
  try {
    res = await fetch(`${API_URL}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    clearTimeout(timer);
  } catch (err) {
    clearTimeout(timer);
    if (err?.name === 'AbortError') {
      throw new Error('The CropLink server took too long to wake up. Please retry.');
    }
    throw new Error('Could not reach the CropLink server. It may be waking up — please try again in a few seconds.');
  }

  let data = null;
  try {
    data = await res.json();
  } catch {
    /* non-JSON response */
  }
  if (!res.ok) {
    const detail = data && data.detail;
    const msg = typeof detail === 'string' ? detail : Array.isArray(detail) ? detail.map((d) => d.msg).join(', ') : null;
    throw new Error(msg || `Request failed (${res.status}).`);
  }
  return data;
}

function persist(data, profile = null) {
  const session = {
    token: data.token,
    userId: data.user_id,
    role: data.role,
    profile: profile || data.profile || null,
  };
  try {
    localStorage.setItem(KEY, JSON.stringify(session));
  } catch {
    /* storage unavailable */
  }
  return session;
}

async function hydrateSession(authData) {
  let profile = null;
  try {
    const me = await apiRequest('/auth/me', { token: authData.token });
    profile = me?.profile || null;
  } catch {
    /* ignore */
  }
  return persist(authData, profile);
}

export async function login({ phone, password }) {
  const data = await apiRequest('/auth/login', { method: 'POST', body: { phone, password } });
  return hydrateSession(data);
}

export async function register({ name, phone, password, role, district }) {
  const data = await apiRequest('/auth/register', {
    method: 'POST',
    body: { name, phone, password, role, district: district || 'Dhaka' },
  });
  return hydrateSession(data);
}

export function getSession() {
  try {
    return JSON.parse(localStorage.getItem(KEY) || 'null');
  } catch {
    return null;
  }
}

export function logout() {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}

export const webApi = {
  getTodayPrices: (market = 'National', lang = 'en') =>
    apiRequest(`/prices/today${market ? `?market=${encodeURIComponent(market)}` : ''}`, { lang }),
  getForecast: (crop, market = 'National', lang = 'en') =>
    apiRequest(`/forecast?crop=${encodeURIComponent(crop)}&market=${encodeURIComponent(market)}`, { lang }),
  getWeather: (district = 'Dhaka', lang = 'en') =>
    apiRequest(`/weather?district=${encodeURIComponent(district)}`, { lang }),
  getFarmerDashboard: (farmerId, lang = 'en') =>
    apiRequest(`/dashboard/farmer/${encodeURIComponent(farmerId)}`, { lang }),
  getBuyerDashboard: (buyerId, lang = 'en') =>
    apiRequest(`/dashboard/buyer/${encodeURIComponent(buyerId)}`, { lang }),
  getAdminDashboard: (lang = 'en') =>
    apiRequest('/dashboard/admin', { lang }),
  decide: (payload, lang = 'en') =>
    apiRequest('/decision/net-profit', { method: 'POST', body: payload, lang }),
  askAssistant: (text, market = 'National', lang = 'en') =>
    apiRequest('/assistant/chat', { method: 'POST', body: { text, message: text, market }, lang }),
  getLots: (lang = 'en') => apiRequest('/lots', { lang }),
  createLot: (payload, lang = 'en') => apiRequest('/lots', { method: 'POST', body: payload, lang }),
  getDemands: (lang = 'en') => apiRequest('/demands', { lang }),
  createDemand: (payload, lang = 'en') => apiRequest('/demands', { method: 'POST', body: payload, lang }),
  createPoolPlan: (demandId, lang = 'en') =>
    apiRequest('/pool/plan', { method: 'POST', body: { demand_id: demandId }, lang }),
  getOrders: (lang = 'en') => apiRequest('/orders', { lang }),
};
