// Uses same-origin /api Vercel proxy in browser (immune to ISP/QUIC blocks on *.onrender.com),
// or VITE_API_URL if explicitly configured.
const defaultApi = typeof window !== 'undefined' ? '/api' : 'https://agrisphere-backend-vb4o.onrender.com';
export const API_URL = (import.meta.env.VITE_API_URL || defaultApi).replace(/\/+$/, '');

export const ROUTES = {
  home: '/',
  login: '/login',
  register: '/register',
  dashboard: '/dashboard',
};
