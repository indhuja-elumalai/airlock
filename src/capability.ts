// Honest on-device check: asks Chrome's built-in Prompt API directly.
// Never guesses. If the API is missing, we say so and the app uses cloud.

export type NanoStatus =
  | "available"
  | "downloadable"
  | "downloading"
  | "unavailable"
  | "unsupported";

export interface Capability {
  status: NanoStatus;
  detail: string;
}

export async function checkOnDevice(): Promise<Capability> {
  const LM = (globalThis as any).LanguageModel;
  if (!LM || typeof LM.availability !== "function") {
    return {
      status: "unsupported",
      detail:
        "No Prompt API (LanguageModel) in this browser. Needs desktop Chrome 139+ with the on-device model enabled. Using cloud.",
    };
  }
  try {
    const s = String(await LM.availability()) as NanoStatus;
    const details: Record<string, string> = {
      available: "Gemini Nano is ready on this device.",
      downloadable:
        "Gemini Nano can be downloaded. The first hybrid call starts the download (may take minutes); cloud is used meanwhile.",
      downloading: "Gemini Nano is downloading. Cloud is used until it finishes.",
      unavailable:
        "This device can't run Gemini Nano (hardware/storage/flags). Using cloud.",
    };
    return { status: s, detail: details[s] ?? `Chrome reported: ${s}` };
  } catch (e) {
    return { status: "unavailable", detail: `availability() threw: ${(e as Error).message}` };
  }
}
