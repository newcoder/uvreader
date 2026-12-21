// Tiny placeholder renderer for prompt documents in prompts/*.txt.
// Only {{name}} placeholders are replaced; all other text stays untouched.
export function renderPrompt(template, values = {}) {
  return String(template ?? "").replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (whole, key) => (
    Object.prototype.hasOwnProperty.call(values, key) ? String(values[key] ?? "") : whole
  ));
}
