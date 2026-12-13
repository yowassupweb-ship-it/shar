/** «claude-sonnet-5-5» → «Sonnet 5.5», «gemini-3.5-flash-lite» → «3.5 Flash-Lite»: человеку не нужен идентификатор API. */
export function modelLabel(model?: string): string {
  if (!model) return '';
  const words = model.replace(/^(claude|gemini|gpt)-/i, '').split('-');
  const out: string[] = [];
  for (const w of words) {
    if (/^\d+$/.test(w) && /^\d+$/.test(out[out.length - 1] || '')) out[out.length - 1] += `.${w}`;
    else out.push(/^\d/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1));
  }
  return out.join(' ').replace(' Lite', '-Lite').replace(/\s+\d{8}$/, '');
}
