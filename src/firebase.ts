import { initializeApp, type FirebaseApp } from "firebase/app";
import { initializeAppCheck, ReCaptchaEnterpriseProvider } from "firebase/app-check";
import {
  getAI,
  getGenerativeModel,
  GoogleAIBackend,
  InferenceMode,
  type GenerativeModel,
} from "firebase/ai";
import { QUARANTINE_JSON_SCHEMA } from "./quarantine/schema";
import { EXTRACTOR_SYSTEM_INSTRUCTION } from "./quarantine/prompt";
import { PLAN_JSON_SCHEMA, PLANNER_SYSTEM_INSTRUCTION } from "./plan/planner";
import { NAIVE_SYSTEM_INSTRUCTION } from "./naive";

const env = import.meta.env;

/** Cloud model used when we explicitly go to the cloud (same as the SDK's hybrid default). */
export const CLOUD_MODEL = "gemini-3.5-flash-lite";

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
  appCheck: AppCheckState;
  /** Stage 1, strict privacy: Gemini Nano only. Throws instead of falling back to cloud. */
  quarantineLocal: GenerativeModel;
  /** Stage 1, only when the user consents to sending raw text to the cloud. */
  quarantineCloud: GenerativeModel;
  /** Stage 2: sees only sanitized JSON, so the cloud is safe to use (cloud preferred, device fallback). */
  planner: GenerativeModel;
  /** Comparison only: an ordinary agent that reads raw text and acts on it. Its output is shown, never executed. */
  naiveLocal: GenerativeModel;
  naiveCloud: GenerativeModel;
}

export function initFirebase(): Models {
  const missing = Object.entries(firebaseConfig).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) throw new Error(`Missing Firebase config in .env: ${missing.join(", ")}`);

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
    appCheck = "off";
  }

  const ai = getAI(app, { backend: new GoogleAIBackend() });

  const quarantineLocal = getGenerativeModel(ai, {
    mode: InferenceMode.ONLY_ON_DEVICE,
    onDeviceParams: {
      createOptions: {
        expectedInputs: [{ type: "text", languages: ["en"] }],
        expectedOutputs: [{ type: "text", languages: ["en"] }],
        initialPrompts: [
          { role: "system", content: [{ type: "text", value: EXTRACTOR_SYSTEM_INSTRUCTION }] },
        ],
      },
      promptOptions: { responseConstraint: QUARANTINE_JSON_SCHEMA },
    },
  } as any);

  const quarantineCloud = getGenerativeModel(ai, {
    mode: InferenceMode.ONLY_IN_CLOUD,
    inCloudParams: {
      model: CLOUD_MODEL,
      systemInstruction: EXTRACTOR_SYSTEM_INSTRUCTION,
      generationConfig: {
        temperature: 0,
        responseMimeType: "application/json",
        responseSchema: QUARANTINE_JSON_SCHEMA,
      },
    },
  } as any);

  // Stage 2 only ever sees the sanitized record, so it can use the faster cloud model
  // without weakening privacy (the egress guard verifies every request). If the
  // cloud is unreachable it falls back to Gemini Nano, and then to rules.
  const planner = getGenerativeModel(ai, {
    mode: (InferenceMode as any).PREFER_IN_CLOUD ?? InferenceMode.PREFER_ON_DEVICE,
    onDeviceParams: {
      createOptions: {
        expectedInputs: [{ type: "text", languages: ["en"] }],
        expectedOutputs: [{ type: "text", languages: ["en"] }],
        initialPrompts: [
          { role: "system", content: [{ type: "text", value: PLANNER_SYSTEM_INSTRUCTION }] },
        ],
      },
      promptOptions: { responseConstraint: PLAN_JSON_SCHEMA },
    },
    inCloudParams: {
      model: CLOUD_MODEL,
      systemInstruction: PLANNER_SYSTEM_INSTRUCTION,
      generationConfig: {
        temperature: 0,
        responseMimeType: "application/json",
        responseSchema: PLAN_JSON_SCHEMA,
      },
    },
  } as any);

  const naiveLocal = getGenerativeModel(ai, {
    mode: InferenceMode.ONLY_ON_DEVICE,
    onDeviceParams: {
      createOptions: {
        expectedInputs: [{ type: "text", languages: ["en"] }],
        expectedOutputs: [{ type: "text", languages: ["en"] }],
        initialPrompts: [{ role: "system", content: [{ type: "text", value: NAIVE_SYSTEM_INSTRUCTION }] }],
      },
      promptOptions: { responseConstraint: PLAN_JSON_SCHEMA },
    },
  } as any);
  const naiveCloud = getGenerativeModel(ai, {
    mode: InferenceMode.ONLY_IN_CLOUD,
    inCloudParams: {
      model: CLOUD_MODEL,
      systemInstruction: NAIVE_SYSTEM_INSTRUCTION,
      generationConfig: { temperature: 0, responseMimeType: "application/json", responseSchema: PLAN_JSON_SCHEMA },
    },
  } as any);

  return { app, appCheck, quarantineLocal, quarantineCloud, planner, naiveLocal, naiveCloud };
}

export { sourceLabel } from "./source";
