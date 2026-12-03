// Firebase project settings (Firebase console → Project settings → Your apps).
// These are not secrets: access is controlled by the database rules
// (firebase-rules.json) and every upload is encrypted with a per-game key.
//
// Leave FIREBASE as null until the project exists; the app then works as a
// single phone and the sharing buttons explain that sync isn't set up.
export const FIREBASE = {
  apiKey: 'AIzaSyBR0hKofn3xgvHCSqXFjksJR7IBXgmKebI',
  authDomain: 'laxapp-3e693.firebaseapp.com',
  databaseURL: 'https://laxapp-3e693-default-rtdb.firebaseio.com',
  projectId: 'laxapp-3e693',
};

/** Settings in use. Tests can point the app at a local stand-in server. */
export function cloudConfig() {
  const override = globalThis.__LAX_CLOUD_CONFIG__;
  const cfg = override || FIREBASE;
  if (!cfg || !cfg.apiKey || !cfg.databaseURL) return null;
  return {
    ...cfg,
    databaseURL: cfg.databaseURL.replace(/\/+$/, ''),
    authURL: cfg.authURL || 'https://identitytoolkit.googleapis.com/v1',
    tokenURL: cfg.tokenURL || 'https://securetoken.googleapis.com/v1',
  };
}
