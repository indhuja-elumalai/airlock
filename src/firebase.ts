import { initializeApp, type FirebaseApp } from "firebase/app";
import { initializeAppCheck, ReCaptchaEnterpriseProvider } from "firebase/app-check";
import {
  getAI,
  getGenerativeModel,
  GoogleAIBackend,
  InferenceMode,
  type GenerativeModel,
} from "firebase/ai";

const env = import.meta.env;

const firebaseConfig = {
  apiKey: env.VITE_FIREBASE_API_KEY,
  authDomain: env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: env.VITE_FIREBASE_APP_ID,
};

export type AppCheckState = "debug" | "recaptcha" | "off";

export interface Models {
  app: FirebaseApp;
  hybrid: GenerativeModel; // prefers Gemini Nano, falls back to cloud
  cloud: GenerativeModel; // cloud only (for comparison / long docs)
  appCheck: AppCheckState;
}

export function initFirebase(): Models {
  const missing = Object.entries(firebaseConfig)
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length) {
    throw new Error(`Missing Firebase config in .env: ${missing.join(", ")}`);
  }

  // Debug token ONLY in local dev builds. Never shipped to production.
  let appCheck: AppCheckState = "off";
  if (env.DEV && env.VITE_APPCHECK_DEBUG_TOKEN) {
    (self as any).FIREBASE_APPCHECK_DEBUG_TOKEN = env.VITE_APPCHECK_DEBUG_TOKEN;
    appCheck = "debug";
  }

  const app = initializeApp(firebaseConfig);

  if (env.VITE_RECAPTCHA_SITE_KEY) {
    initializeAppCheck(app, {
      provider: new ReCaptchaEnterpriseProvider(env.VITE_RECAPTCHA_SITE_KEY),
      isTokenAutoRefreshEnabled: true,
    });
    if (appCheck === "off") appCheck = "recaptcha";
  } else {
    appCheck = "off"; // App Check needs a provider registered even in debug mode
  }

  const ai = getAI(app, { backend: new GoogleAIBackend() });
  const hybrid = getGenerativeModel(ai, { mode: InferenceMode.PREFER_ON_DEVICE });
  const cloud = getGenerativeModel(ai, { mode: InferenceMode.ONLY_IN_CLOUD });

  return { app, hybrid, cloud, appCheck };
}

/** Normalise the SDK's inferenceSource ("on_device" / "in_cloud") to a UI label. */
export function sourceLabel(src: unknown): "ON-DEVICE" | "CLOUD" | "UNKNOWN" {
  const s = String(src ?? "").toLowerCase();
  if (s.includes("device")) return "ON-DEVICE";
  if (s.includes("cloud")) return "CLOUD";
  return "UNKNOWN";
}
