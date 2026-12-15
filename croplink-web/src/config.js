// Use same-origin /api Vercel proxy in browser whenever unset or pointing to *.onrender.com
// so ISP/QUIC blocks on *.onrender.com never break browser requests.
const envUrl = (import.meta.env.VITE_API_URL || '').trim().replace(/\/+$/, '');
const useSameOriginProxy = typeof window !== 'undefined' && (!envUrl || envUrl.includes('.onrender.com'));
export const API_URL = useSameOriginProxy ? '/api' : (envUrl || 'https://agrisphere-backend-vb4o.onrender.com');

export const ROUTES = {
  home: '/',
  login: '/login',
  register: '/register',
  dashboard: '/dashboard',
  docs: '/docs',
};
