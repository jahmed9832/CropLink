import { lazy, Suspense } from 'react';
import { usePath } from './router.jsx';
import LandingPage from './pages/LandingPage.jsx';

const AuthPage = lazy(() => import('./pages/AuthPage.jsx'));
const DashboardPage = lazy(() => import('./pages/DashboardPage.jsx'));
const DocsPage = lazy(() => import('./pages/DocsPage.jsx'));

export default function App() {
  const path = usePath();
  if (path === '/login' || path === '/register') {
    return (
      <Suspense fallback={null}>
        <AuthPage mode={path === '/login' ? 'login' : 'register'} />
      </Suspense>
    );
  }
  if (path === '/dashboard') {
    return (
      <Suspense fallback={null}>
        <DashboardPage />
      </Suspense>
    );
  }
  if (path === '/docs') {
    return (
      <Suspense fallback={null}>
        <DocsPage />
      </Suspense>
    );
  }
  return <LandingPage />;
}
