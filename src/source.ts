/** Normalise the SDK's inferenceSource ("on_device" / "in_cloud") to a UI label. */
export function sourceLabel(src: unknown): "ON-DEVICE" | "CLOUD" | "UNKNOWN" {
  const s = String(src ?? "").toLowerCase();
  if (s.includes("device")) return "ON-DEVICE";
  if (s.includes("cloud")) return "CLOUD";
  return "UNKNOWN";
}
