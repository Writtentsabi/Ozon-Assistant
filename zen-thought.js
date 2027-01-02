// Structured Zen thought extraction.
//
// The model is instructed to emit [[ZEN_THOUGHT]]...[[/ZEN_THOUGHT]]
// before the answer, but models drift: legacy <div class="thought">,
// <thought> tags, fenced blocks, JSON envelopes and "Thought:" headings
// all appeared in the wild and the thought silently vanished (or leaked
// into the answer). The server normalises every variant into a separate
// `thought` field so clients never parse HTML to find it. When the model
// produced no thought at all, thought stays empty — never fabricated.

const MAX_THOUGHT_CHARS = 8000;

export function normalizeThoughtMode(value) {
  const mode = String(value || '').trim().toLowerCase();
  return ['hidden', 'open', 'never'].includes(mode) ? mode : 'hidden';
}

function cleanThought(value) {
  return String(value || '')
    .replace(/<\/?(?:p|br|div|span)[^>]*>/gi, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_THOUGHT_CHARS);
}

const PATTERNS = [
  /\[\[ZEN_THOUGHT\]\]([\s\S]*?)\[\[\/ZEN_THOUGHT\]\]/i,
  /<div\b[^>]*\bclass\s*=\s*(?:"[^"]*\bthought\b[^"]*"|'[^']*\bthought\b[^']*')[^>]*>([\s\S]*?)<\/div>/i,
  /<thought\b[^>]*>([\s\S]*?)<\/thought>/i,
  /```(?:thought|thinking|reasoning)\s*\n([\s\S]*?)```/i,
  // "Thought: ...\n---\n answer" / "Σκέψη: ...\n---\n απάντηση"
  /^\s*(?:#{1,3}\s*)?(?:thought|thinking|reasoning|σκέψη)\s*:\s*([\s\S]*?)\n\s*(?:-{3,}|\*{3,})\s*\n/i,
];

export function extractThought(rawText) {
  let text = String(rawText ?? '');
  let thought = '';

  // JSON envelope: {"thought": "...", "text"|"answer"|"response": "..."}
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      const answer = parsed?.text ?? parsed?.answer ?? parsed?.response;
      if (typeof answer === 'string' && typeof parsed?.thought === 'string') {
        thought = cleanThought(parsed.thought);
        text = answer;
      }
    } catch { /* not JSON, fall through */ }
  }

  // Strip every recognised thought block (models sometimes emit two);
  // keep the first non-empty as the thought.
  for (const pattern of PATTERNS) {
    let match;
    const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g');
    while ((match = global.exec(text)) !== null) {
      if (!thought) thought = cleanThought(match[1]);
      text = text.slice(0, match.index) + text.slice(match.index + match[0].length);
      global.lastIndex = match.index;
    }
  }

  return { text: text.trim(), thought };
}

/** Normalise a chat payload: separate thought field, mode honoured. */
export function withThought(payload, mode = 'hidden') {
  if (!payload || typeof payload !== 'object' || typeof payload.text !== 'string') {
    return payload;
  }
  const { text, thought } = extractThought(payload.text);
  const existing = typeof payload.thought === 'string' ? cleanThought(payload.thought) : '';
  const finalThought = normalizeThoughtMode(mode) === 'never' ? '' : (existing || thought);
  return { ...payload, text, thought: finalThought };
}
