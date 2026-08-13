const TOOL_VERSION = '0.1.0';

function jsonReplacer(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') {
    // Preserve precision when the value exceeds safe integer range.
    return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  }
  return value;
}

/** Pretty-printed, deterministic JSON. Handles BigInt and undefined safely. */
export function renderJson(data: unknown): string {
  return JSON.stringify(data, jsonReplacer, 2);
}

/** Wraps a payload in a stable envelope describing the tool, version and kind of report. */
export function jsonEnvelope(kind: string, data: unknown): object {
  return {
    tool: 'copilot-stats',
    version: TOOL_VERSION,
    kind,
    generatedAt: new Date().toISOString(),
    data,
  };
}
