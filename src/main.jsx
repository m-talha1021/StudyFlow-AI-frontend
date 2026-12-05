import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.jsx'
import ErrorBoundary from './ErrorBoundary.jsx'
import { firebaseConfigError, missingFirebaseConfig } from './firebase.js'

// Google Analytics 4: loaded ONLY when VITE_GA_MEASUREMENT_ID is set.
// No measurement ID is hardcoded; without the env var this is a no-op.
function initAnalytics() {
  const measurementId = import.meta.env.VITE_GA_MEASUREMENT_ID;
  if (!measurementId || typeof document === 'undefined') return;
  try {
    const script = document.createElement('script');
    script.async = true;
    script.src = `https://www.googletagmanager.com/gtag/js?id=${measurementId}`;
    document.head.appendChild(script);
    window.dataLayer = window.dataLayer || [];
    const gtag = (...args) => window.dataLayer.push(args);
    window.gtag = gtag;
    gtag('js', new Date());
    gtag('config', measurementId);
  } catch {
    // Analytics must never break the app.
  }
}

initAnalytics()

// Service worker (Round 109): makes StudyQue installable and speeds up
// repeat visits. The worker itself is deliberately conservative —
// hashed /assets/ files cache-first, page loads network-first, API
// calls never cached — so a deploy is never masked by a stale shell.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      // Offline support is a bonus; never break the app for it.
    })
  })
}

// Shown instead of the app when Firebase env vars are missing, so a
// misconfigured deploy shows what to fix instead of a blank page.
function FirebaseSetupNeeded() {
  return (
    <div
      style={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: '#1e1b4b',
        color: '#ffffff',
        fontFamily: 'system-ui, -apple-system, sans-serif',
        padding: '24px',
        boxSizing: 'border-box',
      }}
    >
      <div style={{ maxWidth: '520px', textAlign: 'center' }}>
        <h1 style={{ fontSize: '28px', margin: '0 0 12px' }}>Setup needed</h1>
        <p style={{ fontSize: '16px', lineHeight: 1.6, opacity: 0.9 }}>
          StudyQue is not configured yet. The following environment
          variables are missing — set them in Vercel (Project Settings →
          Environment Variables) and redeploy:
        </p>
        <ul
          style={{
            listStyle: 'none',
            padding: 0,
            margin: '16px 0',
            textAlign: 'left',
            display: 'inline-block',
          }}
        >
          {missingFirebaseConfig.map((name) => (
            <li
              key={name}
              style={{
                fontFamily: 'monospace',
                fontSize: '15px',
                background: 'rgba(255,255,255,0.12)',
                borderRadius: '6px',
                padding: '8px 12px',
                marginBottom: '8px',
              }}
            >
              {name}
            </li>
          ))}
        </ul>
        <p style={{ fontSize: '14px', opacity: 0.7 }}>
          {firebaseConfigError}
        </p>
      </div>
    </div>
  )
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <ErrorBoundary>
      {firebaseConfigError ? <FirebaseSetupNeeded /> : <App />}
    </ErrorBoundary>
  </StrictMode>,
)
