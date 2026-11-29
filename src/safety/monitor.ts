// LIVE MONITORING — current stage, on-device vs cloud, tool calls, decisions,
// and a running token / cost ESTIMATE (chars ÷ 4; on-device is free).

/** Illustrative cloud rates in USD per 1M tokens. Update to current Gemini pricing before quoting numbers. */
export const CLOUD_RATE = { inputPerM: 0.10, outputPerM: 0.40 };

export interface Metrics {
  onDeviceCalls: number;
  cloudCalls: number;
  ruleFallbacks: number;
  onDeviceTokens: number;
  cloudInTokens: number;
  cloudOutTokens: number;
  toolCalls: number;
  blocked: number;
  quarantined: number;
}

export const metrics: Metrics = {
  onDeviceCalls: 0, cloudCalls: 0, ruleFallbacks: 0, onDeviceTokens: 0,
  cloudInTokens: 0, cloudOutTokens: 0, toolCalls: 0, blocked: 0, quarantined: 0,
};

export const estTokens = (chars: number) => Math.ceil(chars / 4);

export function recordModelCall(source: string, promptChars: number, outputChars: number) {
  if (source === "ON-DEVICE") { metrics.onDeviceCalls++; metrics.onDeviceTokens += estTokens(promptChars + outputChars); }
  else if (source === "CLOUD") { metrics.cloudCalls++; metrics.cloudInTokens += estTokens(promptChars); metrics.cloudOutTokens += estTokens(outputChars); }
  else if (source === "RULES") metrics.ruleFallbacks++;
}

export function estCostUSD(): number {
  return (metrics.cloudInTokens * CLOUD_RATE.inputPerM + metrics.cloudOutTokens * CLOUD_RATE.outputPerM) / 1_000_000;
}
