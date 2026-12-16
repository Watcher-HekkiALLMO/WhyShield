// Pull the JSON object out of a model reply. The model is told to answer
// with JSON only, but sometimes wraps it in a code fence or adds a
// sentence before or after. Returns null when no object can be read.
export function parseModelJson(text: string): unknown {
  const unfenced = text
    .replace(/^\s*```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .trim();
  try {
    return JSON.parse(unfenced);
  } catch {
    // fall through: look for an object inside surrounding prose
  }
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(unfenced.slice(start, end + 1));
  } catch {
    return null;
  }
}
