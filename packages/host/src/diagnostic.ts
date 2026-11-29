/** Publish a bounded category once per run. Kernel stderr can contain credentials or unrelated prompts. */
export function diagnosticObserver(report: (category: string) => void) {
  const seen = new Set<string>();
  return (chunk: string) => {
    if (!/\b(warn(?:ing)?|error|failed|fatal)\b/i.test(chunk)) return;
    const category = /\bmcp\b/i.test(chunk) ? "mcp" : /\b(plugin|extension)\b/i.test(chunk) ? "plugin" :
      /\b(auth|login|credential)\b/i.test(chunk) ? "auth" : "runtime";
    if (!seen.has(category)) { seen.add(category); report(category); }
  };
}
