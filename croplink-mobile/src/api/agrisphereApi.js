import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants from 'expo-constants';
import { Platform } from 'react-native';

// Auto-detect PC IP from Expo packager host
const debuggerHost = Constants.expoConfig?.hostUri || Constants.manifest2?.extra?.expoGo?.debuggerHost || '';
const localIp = debuggerHost ? debuggerHost.split(':')[0] : '192.168.0.106';

export const LOCAL_SERVER_URL = `http://${localIp}:8000`;
export const RENDER_SERVER_URL = 'https://agrisphere-backend-vb4o.onrender.com';
export const VERCEL_PROXY_URL = 'https://crop-link-sigma.vercel.app/api';

// In standalone APK build (where anyone installs it), default to Render cloud
export const DEFAULT_SERVER_URL = (typeof __DEV__ !== 'undefined' && __DEV__ && debuggerHost)
  ? LOCAL_SERVER_URL
  : RENDER_SERVER_URL;

const SERVER_URL_KEY = '@croplink_server_url';
const TIMEOUT_MS = 65000;
const TOKEN_KEY = '@croplink_token';
const USER_KEY = '@croplink_user';
const LANG_KEY = '@croplink_lang';

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

class AgriSphereApi {
  constructor() {
    this.baseUrl = DEFAULT_SERVER_URL;
    this.token = null;
    this.lang = 'bn';
    this.isServerAwake = false;
    this.isWakingUp = false;
  }

  async init() {
    try {
      const [savedToken, savedLang, savedUrl] = await Promise.all([
        AsyncStorage.getItem(TOKEN_KEY),
        AsyncStorage.getItem(LANG_KEY),
        AsyncStorage.getItem(SERVER_URL_KEY),
      ]);
      if (savedToken) this.token = savedToken;
      if (savedLang) this.lang = savedLang;
      if (savedUrl) {
        if (savedUrl.includes('.onrender.com') && savedUrl.replace(/\/+$/, '') !== RENDER_SERVER_URL) {
          this.baseUrl = RENDER_SERVER_URL;
          AsyncStorage.setItem(SERVER_URL_KEY, RENDER_SERVER_URL).catch(() => {});
        } else {
          this.baseUrl = savedUrl;
        }
      } else {
        this.baseUrl = DEFAULT_SERVER_URL;
      }
    } catch (_) {}
  }

  async setServerUrl(url) {
    this.baseUrl = url.replace(/\/+$/, '');
    await AsyncStorage.setItem(SERVER_URL_KEY, this.baseUrl);
    this.isServerAwake = false;
    this.isWakingUp = false;
  }

  setLang(lang) {
    this.lang = lang;
    AsyncStorage.setItem(LANG_KEY, lang).catch(() => {});
  }

  async wakeUpServer(onStatusChange, { force = false, maxAttempts = 2 } = {}) {
    if (this.isServerAwake && !force) {
      if (onStatusChange) onStatusChange('active');
      return true;
    }
    if (this.isWakingUp && !force) return false;
    this.isWakingUp = true;
    if (onStatusChange) onStatusChange('waking');

    const candidates =
      this.baseUrl === RENDER_SERVER_URL
        ? [RENDER_SERVER_URL, VERCEL_PROXY_URL]
        : this.baseUrl === VERCEL_PROXY_URL
          ? [VERCEL_PROXY_URL, RENDER_SERVER_URL]
          : [this.baseUrl];

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      for (const candidate of candidates) {
        const prevBase = this.baseUrl;
        try {
          this.baseUrl = candidate;
          const res = await this.health(attempt === 1 ? 6500 : 12000);
          if (res && (res.status === 'ok' || res.status === 'degraded')) {
            this.isServerAwake = true;
            this.isWakingUp = false;
            if (onStatusChange) onStatusChange('active');
            return true;
          }
          this.baseUrl = prevBase;
        } catch (_) {
          this.baseUrl = prevBase;
        }
      }
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 600));
      }
    }

    this.isWakingUp = false;
    if (onStatusChange) onStatusChange('offline');
    return false;
  }

  async request(path, options = {}, customTimeoutMs = TIMEOUT_MS) {
    const url = `${this.baseUrl}${path}`;
    const headers = {
      'Accept-Language': this.lang,
      ...(options.headers || {}),
    };

    if (this.token && !headers['Authorization']) {
      headers['Authorization'] = `Bearer ${this.token}`;
    }

    const isFormData = Boolean(
      options.body && (
        options.body instanceof FormData ||
        typeof options.body.append === 'function' ||
        options.body._parts ||
        Object.prototype.toString.call(options.body) === '[object FormData]'
      )
    );

    if (isFormData) {
      delete headers['Content-Type'];
    } else if (!headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), customTimeoutMs);

    try {
      const res = await fetch(url, {
        ...options,
        headers,
        signal: controller.signal,
      });
      clearTimeout(timeoutId);

      const contentType = res.headers.get('content-type') || '';
      let data = null;
      if (contentType.includes('application/json')) {
        data = await res.json();
      } else {
        data = await res.text();
      }

      if (!res.ok) {
        let msg = 'Request failed';
        if (data && data.detail) {
          msg = typeof data.detail === 'string' ? data.detail : JSON.stringify(data.detail);
        }
        throw new ApiError(res.status, msg);
      }

      this.isServerAwake = true;
      return data;
    } catch (err) {
      clearTimeout(timeoutId);
      // Automatic failover to Vercel edge proxy on network errors (e.g. ISP blocking *.onrender.com)
      if (!(err instanceof ApiError) && !options._failoverTried && this.baseUrl === RENDER_SERVER_URL) {
        this.baseUrl = VERCEL_PROXY_URL;
        return this.request(path, { ...options, _failoverTried: true }, customTimeoutMs);
      }
      if (err.name === 'AbortError') {
        throw new ApiError(0, 'Server is taking longer to respond. Please retry.');
      }
      throw err;
    }
  }

  // Health
  health(timeoutMs = TIMEOUT_MS) {
    return this.request('/health', { method: 'GET' }, timeoutMs);
  }

  // Auth
  async _hydrateUser(data) {
    if (data.token) {
      this.token = data.token;
      await AsyncStorage.setItem(TOKEN_KEY, data.token);
      try {
        const me = await this.request('/auth/me');
        if (me?.profile) data.profile = me.profile;
        if (me?.user_id) data.user_id = me.user_id;
        if (me?.role) data.role = me.role;
      } catch (_) {}
      await AsyncStorage.setItem(USER_KEY, JSON.stringify(data));
    }
    return data;
  }

  async register({ name, phone, password, role = 'farmer', district = 'Gazipur' }) {
    const data = await this.request('/auth/register', {
      method: 'POST',
      body: JSON.stringify({ name, phone, password, role, district }),
    });
    return this._hydrateUser(data);
  }

  async login({ phone, password }) {
    const data = await this.request('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ phone, password }),
    });
    return this._hydrateUser(data);
  }

  forgotPassword(phone) {
    return this.request('/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ phone }),
    });
  }

  resetPassword({ phone, otp, new_password }) {
    return this.request('/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({ phone, otp, new_password }),
    });
  }

  async logout() {
    this.token = null;
    await AsyncStorage.removeItem(TOKEN_KEY);
    await AsyncStorage.removeItem(USER_KEY);
  }

  async getSavedUser() {
    try {
      const userStr = await AsyncStorage.getItem(USER_KEY);
      return userStr ? JSON.parse(userStr) : null;
    } catch (_) {
      return null;
    }
  }

  // Dashboard & Weather
  getFarmerDashboard(farmerId) {
    return this.request(`/dashboard/farmer/${farmerId}`);
  }

  getBuyerDashboard(buyerId) {
    return this.request(`/dashboard/buyer/${buyerId}`);
  }

  getWeather(district = 'Dhaka') {
    return this.request(`/weather?district=${encodeURIComponent(district)}`);
  }

  // Prices & Forecast & Demand Radar
  getTodayPrices(market = 'National') {
    const query = market ? `?market=${encodeURIComponent(market)}` : '';
    return this.request(`/prices/today${query}`);
  }

  getPriceHistory(crop, market = 'National', days = 30) {
    return this.request(`/prices/history?crop=${encodeURIComponent(crop)}&market=${encodeURIComponent(market)}&days=${days}`);
  }

  getForecast(crop, market = 'National') {
    return this.request(`/forecast?crop=${encodeURIComponent(crop)}&market=${encodeURIComponent(market)}`);
  }

  getDemandRadar(crop = '') {
    const q = crop ? `?crop=${encodeURIComponent(crop)}` : '';
    return this.request(`/demand-radar${q}`);
  }

  // Core Decision Engine & Loss
  decide(payload) {
    return this.request('/decision/net-profit', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  assessLoss(payload) {
    return this.request('/loss/assess', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  // Grading & Batches
  async gradePhotoBase64(base64Data, crop = 'auto') {
    return this.request('/grade-json', {
      method: 'POST',
      body: JSON.stringify({
        photo_base64: base64Data,
        crop,
      }),
    });
  }

  async gradePhotoOnly(uri, crop = 'auto') {
    const formData = new FormData();
    const cleanUri = Platform.OS === 'android' ? uri : uri.replace('file://', '');
    formData.append('file', {
      uri: cleanUri,
      name: 'produce.jpg',
      type: 'image/jpeg',
    });
    formData.append('crop', crop);

    return this.request('/grade', {
      method: 'POST',
      body: formData,
    });
  }

  async gradePhotoFromUri(uri, crop = 'auto', quantityKg = 500, district = 'Gazipur', farmerId = null) {
    const formData = new FormData();
    const cleanUri = Platform.OS === 'android' ? uri : uri.replace('file://', '');
    const filename = uri.split('/').pop() || 'produce.jpg';

    formData.append('file', {
      uri: cleanUri,
      name: filename.includes('.') ? filename : 'produce.jpg',
      type: 'image/jpeg',
    });
    formData.append('crop', crop);
    formData.append('quantity_kg', String(quantityKg));
    if (district && typeof district === 'object') {
      if (district.lat != null && district.lon != null) {
        formData.append('lat', String(district.lat));
        formData.append('lon', String(district.lon));
      }
      if (district.district) {
        formData.append('district', String(district.district));
      } else if (district.lat == null || district.lon == null) {
        formData.append('district', 'Dhaka');
      }
    } else {
      formData.append('district', String(district || 'Gazipur'));
    }
    if (farmerId) {
      formData.append('farmer_id', farmerId);
    }

    return this.request('/batches/from-photo', {
      method: 'POST',
      body: formData,
    });
  }

  createBatch(payload) {
    return this.request('/batches', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  getBatches() {
    return this.request('/batches');
  }

  getBatchPassport(batchId) {
    return this.request(`/batches/${batchId}/passport`);
  }

  // Lots & Demands
  getLots(farmerId = null) {
    const q = farmerId ? `?farmer_id=${encodeURIComponent(farmerId)}` : '';
    return this.request(`/lots${q}`);
  }

  createLot(payload) {
    return this.request('/lots', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  getOffersForLot(lotId) {
    return this.request(`/lots/${lotId}/offers`);
  }

  getDemands(buyerId = null) {
    const q = buyerId ? `?buyer_id=${encodeURIComponent(buyerId)}` : '';
    return this.request(`/demands${q}`);
  }

  createDemand(payload) {
    return this.request('/demands', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  // Pooling & Orders
  createPoolPlan(demandId) {
    return this.request('/pool/plan', {
      method: 'POST',
      body: JSON.stringify({ demand_id: demandId }),
    });
  }

  createOrder(payload) {
    return this.request('/orders', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  getOrders() {
    return this.request('/orders');
  }

  recordDelivery(orderId, payload) {
    return this.request(`/orders/${orderId}/delivery`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  payOrder(orderId, action) {
    return this.request(`/orders/${orderId}/payment`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    });
  }

  getDisputeEvidence(orderId) {
    return this.request(`/orders/${orderId}/evidence`);
  }

  // Assistant & Negotiation & Alerts
  askAssistant(message, context = {}) {
    return this.request('/assistant/chat', {
      method: 'POST',
      body: JSON.stringify({
        text: message,
        message,
        market: context.market || 'National',
        ...context,
      }),
    });
  }

  draftCounterOffer(payload) {
    return this.request('/negotiation/counter-offer', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  watchAlert(payload) {
    return this.request('/alerts/watch', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  getAlerts(farmerId) {
    return this.request(`/alerts/farmer/${farmerId}`);
  }

  // Hardware ESP32 Cold-Chain Sensor
  getHardwareDevices() {
    return this.request('/hardware/devices');
  }

  getHardwareReport(deviceId, crop = null) {
    const q = crop ? `?crop=${encodeURIComponent(crop)}` : '';
    return this.request(`/hardware/devices/${encodeURIComponent(deviceId)}/report${q}`);
  }

  sendHardwareCommand(deviceId, payload) {
    return this.request(`/hardware/devices/${encodeURIComponent(deviceId)}/command`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }
}

export const api = new AgriSphereApi();
export default api;
