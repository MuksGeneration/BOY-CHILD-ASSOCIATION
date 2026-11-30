import { initializeApp, getApps, getApp, FirebaseApp } from 'firebase/app';
import { getAuth, Auth, GoogleAuthProvider, connectAuthEmulator } from 'firebase/auth';
import {
  getFirestore,
  initializeFirestore,
  Firestore,
  doc,
  getDocFromServer,
  enableNetwork,
  connectFirestoreEmulator,
} from 'firebase/firestore';
import { getStorage, FirebaseStorage } from 'firebase/storage';
import { getFunctions, Functions } from 'firebase/functions';
import { initializeAppCheck, ReCaptchaEnterpriseProvider, AppCheck } from 'firebase/app-check';
import { getAnalytics, isSupported as isAnalyticsSupported, Analytics } from 'firebase/analytics';
import appletConfig from '../../../firebase-applet-config.json';

const FIRESTORE_DATABASE_ID_REGEX = /^(?:\(default\)|[a-z][a-z0-9-]{2,62}[a-z0-9])$/;

export function isValidFirestoreDatabaseId(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed.includes('://') || trimmed.includes('firebaseio.com') || trimmed.includes('/')) {
    return false;
  }
  return FIRESTORE_DATABASE_ID_REGEX.test(trimmed);
}

export function resolveFirestoreDatabaseId(envValue?: string, appletValue?: string): string {
  const cleanEnv = (envValue || '').trim();
  const cleanApplet = (appletValue || '').trim();
  if (isValidFirestoreDatabaseId(cleanEnv) && !(cleanEnv === '(default)' && isValidFirestoreDatabaseId(cleanApplet) && cleanApplet !== '(default)')) {
    return cleanEnv;
  }
  if (isValidFirestoreDatabaseId(cleanApplet)) {
    return cleanApplet;
  }
  if (isValidFirestoreDatabaseId(cleanEnv)) {
    return cleanEnv;
  }
  return '(default)';
}

function pickConfigValue(envValue: string | undefined, appletValue: string | undefined, blocked: string[] = []): string {
  const cleanEnv = (envValue || '').trim();
  if (cleanEnv && !blocked.includes(cleanEnv) && cleanEnv !== 'undefined' && cleanEnv !== 'null') {
    return cleanEnv;
  }
  return (appletValue || '').trim();
}

export const firebaseConfig = {
  apiKey: pickConfigValue(import.meta.env.VITE_FIREBASE_API_KEY, appletConfig.apiKey, ['MY_FIREBASE_API_KEY']),
  authDomain: pickConfigValue(import.meta.env.VITE_FIREBASE_AUTH_DOMAIN, appletConfig.authDomain),
  projectId: pickConfigValue(import.meta.env.VITE_FIREBASE_PROJECT_ID, appletConfig.projectId, ['remixed-project-id']),
  storageBucket: pickConfigValue(import.meta.env.VITE_FIREBASE_STORAGE_BUCKET, appletConfig.storageBucket),
  messagingSenderId: pickConfigValue(
    import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
    appletConfig.messagingSenderId
  ),
  appId: pickConfigValue(import.meta.env.VITE_FIREBASE_APP_ID, appletConfig.appId),
  measurementId: pickConfigValue(import.meta.env.VITE_FIREBASE_MEASUREMENT_ID, appletConfig.measurementId),
  firestoreDatabaseId: resolveFirestoreDatabaseId(
    import.meta.env.VITE_FIREBASE_DATABASE_ID,
    appletConfig.firestoreDatabaseId
  ),
};

export interface FirebaseConfigValidation {
  valid: boolean;
  issues: string[];
  projectId: string;
  databaseId: string;
}

export function validateFirebaseConfig(cfg = firebaseConfig): FirebaseConfigValidation {
  const issues: string[] = [];
  if (!cfg.apiKey || cfg.apiKey === 'MY_FIREBASE_API_KEY') {
    issues.push('Missing or placeholder Firebase API key.');
  }
  if (!cfg.authDomain) {
    issues.push('Missing Firebase authDomain.');
  }
  if (!cfg.projectId || cfg.projectId === 'remixed-project-id') {
    issues.push('Missing or placeholder Firebase projectId.');
  }
  if (!cfg.storageBucket) {
    issues.push('Missing Firebase storageBucket.');
  }
  if (!cfg.appId) {
    issues.push('Missing Firebase appId.');
  }
  if (!isValidFirestoreDatabaseId(cfg.firestoreDatabaseId || '')) {
    issues.push('Invalid Firestore databaseId (expected a Cloud Firestore database ID, not a URL).');
  }
  return {
    valid: issues.length === 0,
    issues,
    projectId: cfg.projectId,
    databaseId: cfg.firestoreDatabaseId,
  };
}

export const firebaseValidation = validateFirebaseConfig(firebaseConfig);
export const isFirebaseConfigured = firebaseValidation.valid;

export const isEmulatorEnabled =
  import.meta.env.DEV &&
  import.meta.env.MODE !== 'test' &&
  import.meta.env.VITE_USE_FIREBASE_EMULATORS === 'true';

let app: FirebaseApp | null = null;
let auth: Auth | null = null;
let db: Firestore | null = null;
let storage: FirebaseStorage | null = null;
let functions: Functions | null = null;
let appCheck: AppCheck | null = null;
let analytics: Analytics | null = null;
let appCheckStatus: 'unconfigured' | 'initialized' | 'error' = 'unconfigured';
let emulatorConnected = false;

function initFirestoreSingleton(firebaseApp: FirebaseApp, databaseId: string): Firestore {
  const targetDbId = databaseId && databaseId !== '(default)' ? databaseId : undefined;
  try {
    // experimentalForceLongPolling avoids WebChannel HTTP/2 streaming stalls that cause
    // "Failed to get document because the client is offline" in iframes, proxies, and mobile networks.
    return initializeFirestore(
      firebaseApp,
      {
        experimentalForceLongPolling: true,
      },
      targetDbId
    );
  } catch {
    return targetDbId ? getFirestore(firebaseApp, targetDbId) : getFirestore(firebaseApp);
  }
}

if (isFirebaseConfigured) {
  try {
    app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApp();
    auth = getAuth(app);
    db = initFirestoreSingleton(app, firebaseConfig.firestoreDatabaseId);
    storage = getStorage(app);
    functions = getFunctions(app);

    if (isEmulatorEnabled && !emulatorConnected && import.meta.env.MODE !== 'test') {
      try {
        connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
        connectFirestoreEmulator(db, '127.0.0.1', 8080);
        emulatorConnected = true;
      } catch (emuErr) {
        console.warn('Explicit Firebase emulator connection skipped:', emuErr);
      }
    }

    if (typeof window !== 'undefined' && import.meta.env.MODE !== 'test') {
      isAnalyticsSupported()
        .then((supported) => {
          if (supported && app) {
            try {
              analytics = getAnalytics(app);
            } catch {
              // Analytics skipped in restricted preview contexts
            }
          }
        })
        .catch(() => {
          // Analytics unsupported in restricted environments
        });
    }

    const recaptchaSiteKey = (
      import.meta.env.VITE_FIREBASE_RECAPTCHA_SITE_KEY ||
      appletConfig.recaptchaSiteKey ||
      ''
    ).trim();

    if (recaptchaSiteKey && typeof window !== 'undefined' && import.meta.env.MODE !== 'test') {
      try {
        appCheck = initializeAppCheck(app, {
          provider: new ReCaptchaEnterpriseProvider(recaptchaSiteKey),
          isTokenAutoRefreshEnabled: true,
        });
        appCheckStatus = 'initialized';
      } catch {
        appCheckStatus = 'error';
      }
    }
  } catch (error) {
    console.error('Error initializing Firebase SDK:', error);
  }
}

export async function ensureFirestoreNetworkEnabled(timeoutMs = 1500): Promise<void> {
  if (!db) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      enableNetwork(db),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } catch {
    // Ignore transient errors while bringing network back online
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function getFirebaseDiagnosticSnapshot() {
  return {
    configured: isFirebaseConfigured,
    configIssues: firebaseValidation.issues,
    projectId: firebaseConfig.projectId,
    databaseId: firebaseConfig.firestoreDatabaseId,
    appCheckStatus,
    emulatorActive: emulatorConnected,
  };
}

export async function testFirestoreConnection(): Promise<boolean> {
  if (!db || !isFirebaseConfigured) return false;
  try {
    await ensureFirestoreNetworkEnabled();
    await getDocFromServer(doc(db, 'test', 'connection'));
    return true;
  } catch {
    return false;
  }
}

export const googleProvider = new GoogleAuthProvider();
export { app, auth, db, storage, functions, appCheck, analytics };
