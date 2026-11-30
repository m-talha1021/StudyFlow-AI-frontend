// ROUND 94 — Firebase loads LAZILY, off the first paint.
//
// Before this round, this module statically imported firebase/app,
// firebase/auth and firebase/firestore, so the whole SDK (~150KB gzip)
// shipped inside the first-paint JS bundle even though the welcome page
// needs none of it. Now this module contains NO Firebase imports at all:
// the SDK is fetched with dynamic import() the first time getFirebase()
// is called, and the promise is cached so later calls are free.
//
// What still works synchronously (no SDK needed):
// - missingFirebaseConfig / firebaseConfigError: pure env-var checks, so
//   main.jsx can still gate on them without pulling the SDK in.
// - getFirebase(): returns a promise resolving to { app, auth, db, ... }
//   where ... spreads every named export of firebase/auth and
//   firebase/firestore, so callers write fb.doc(...), fb.signOut(fb.auth),
//   new fb.GoogleAuthProvider(), etc. — the same API surface as before,
//   just reached through one awaited call.

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
};

// Required Firebase configuration (env var name per config key).
// Unlike before, a missing value must NEVER throw here: a throw at import
// time blanked the whole page for every visitor. Instead we record which
// env vars are missing and main.jsx renders a "Setup needed" screen.
const requiredConfig = [
  { key: "apiKey", envVar: "VITE_FIREBASE_API_KEY" },
  { key: "authDomain", envVar: "VITE_FIREBASE_AUTH_DOMAIN" },
  { key: "projectId", envVar: "VITE_FIREBASE_PROJECT_ID" },
  { key: "appId", envVar: "VITE_FIREBASE_APP_ID" },
];

export const missingFirebaseConfig = requiredConfig
  .filter(({ key }) => !firebaseConfig[key])
  .map(({ envVar }) => envVar);

export const firebaseConfigError =
  missingFirebaseConfig.length > 0
    ? `Missing Firebase configuration: ${missingFirebaseConfig.join(", ")}. ` +
      "Set the VITE_FIREBASE_* environment variables in Vercel and redeploy."
    : null;

// Cached promise for the one-time SDK load. The first caller (the session
// listener effect in App.jsx, on mount) starts the download; every later
// caller reuses the same promise. A failed load clears the cache so a
// later retry can succeed instead of caching the rejection forever.
let firebasePromise = null;

export function getFirebase() {
  if (firebasePromise) return firebasePromise;
  firebasePromise = (async () => {
    // main.jsx gates the whole app on firebaseConfigError, so this should
    // never happen in production — but never initialise with a bad config.
    if (missingFirebaseConfig.length > 0) {
      return { app: null, auth: null, db: null };
    }
    const [appMod, authMod, firestoreMod] = await Promise.all([
      import("firebase/app"),
      import("firebase/auth"),
      import("firebase/firestore"),
    ]);
    // Prevent duplicate initialization during hot reload.
    const app = appMod.getApps().length
      ? appMod.getApp()
      : appMod.initializeApp(firebaseConfig);
    const auth = authMod.getAuth(app);
    const db = firestoreMod.getFirestore(app);
    return { app, auth, db, ...authMod, ...firestoreMod };
  })();
  firebasePromise.catch(() => {
    firebasePromise = null;
  });
  return firebasePromise;
}

// Backwards-compatible synchronous exports are gone on purpose: there is
// no `auth` / `db` value until the SDK loads. Every consumer awaits
// getFirebase() instead (see App.jsx, Planner.jsx, phase2.jsx).
export default getFirebase;
