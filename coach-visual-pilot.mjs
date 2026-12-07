// Optional, read-only color cue. Never used to drive the training.
const COLORS = new Set(["red", "blue", "yellow", "green", "orange", "purple", "pink", "black", "white", "brown"]);

export function visualPilotAllowed({ enabled, requested, topic, authorized }) {
  return enabled === "true" && requested === true && topic === "colors" && authorized === true;
}

export function colorFromCoachTurn(transcript) {
  if (typeof transcript !== "string" || transcript.length > 4096) return null;
  const text = transcript.normalize("NFKC").toLowerCase();
  const markers = [...text.matchAll(/\brepeat\s+after\s+me\b/g)];
  // Ambiguous or missing cues must not produce an image.
  if (markers.length !== 1) return null;
  const suffix = text.slice(markers[0].index + markers[0][0].length)
    .replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, "");
  return COLORS.has(suffix) ? suffix : null;
}

export function emitVisualPilotColor(ws, enabled, transcript) {
  if (!enabled) return;
  try {
    if (ws.readyState !== ws.OPEN || ws.bufferedAmount > 65536) return;
    ws.send(JSON.stringify({ type: "visualPilotColor", color: colorFromCoachTurn(transcript) }), () => {});
  } catch {
    // Visual hints must never affect the primary WebSocket flow.
  }
}
