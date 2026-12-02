// Mirrors RENDER_SERVER_URL in croplink-mobile/src/api/agrisphereApi.js.
export const API_URL = (import.meta.env.VITE_API_URL || 'https://croplink-9jv9.onrender.com').replace(/\/+$/, '');

export const ROUTES = {
  home: '/',
  login: '/login',
  register: '/register',
  dashboard: '/dashboard',
};
