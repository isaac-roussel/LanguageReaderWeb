import type { LexiconEntry } from '../types';
import type { Sentence } from './text';
import { isWordToken } from './text';
import { normalizedKey } from './lexicon';

const libreTranslateBaseUrl = 'http://127.0.0.1:5000';

export type AutoFillCandidate = { key: string; word: string };
export type TranslationCheck =
  | { ok: true; translation: string }
  | { ok: false; reason: string };

type LoopbackRequestInit = RequestInit & { targetAddressSpace?: 'loopback' };

async function loopbackFetch(path: string, init: RequestInit = {}, timeoutMs = 25000) {
  const controller = new AbortController();
  const externalSignal = init.signal;
  const abortFromExternal = () => controller.abort(externalSignal?.reason);
  externalSignal?.addEventListener('abort', abortFromExternal, { once: true });
  const timeout = window.setTimeout(() => controller.abort(new Error('LibreTranslate request timed out.')), timeoutMs);
  try {
    return await fetch(`${libreTranslateBaseUrl}${path}`, {
      ...init,
      signal: controller.signal,
      targetAddressSpace: 'loopback'
    } as LoopbackRequestInit);
  } finally {
    window.clearTimeout(timeout);
    externalSignal?.removeEventListener('abort', abortFromExternal);
  }
}

export function collectAutoFillCandidates(sentences: Sentence[], entries: Map<string, LexiconEntry>): AutoFillCandidate[] {
  const candidates: AutoFillCandidate[] = [];
  const seen = new Set<string>();

  for (const sentence of sentences) {
    for (const token of sentence.tokens) {
      if (!isWordToken(token) || !/\p{L}/u.test(token)) continue;
      const word = token.trim();
      const key = normalizedKey(word);
      if (!key || seen.has(key)) continue;
      seen.add(key);

      const existing = entries.get(key);
      if (existing && (existing.status !== 1 || existing.native.some(definition => definition.trim()))) continue;
      candidates.push({ key, word: existing?.target || word });
    }
  }

  return candidates;
}

export function checkTranslation(word: string, translation: string): TranslationCheck {
  const output = translation.replace(/\s+/g, ' ').trim();
  const lowered = output.toLowerCase();
  const source = word.trim().toLowerCase();
  const banned = new Set([
    'translation results',
    'source text',
    'dictionary',
    'translator',
    'libretranslate',
    'type or paste text to translate',
    'translate text'
  ]);

  if (!output) return { ok: false, reason: 'Empty result' };
  if (lowered === source) return { ok: false, reason: 'Same as source' };
  if (banned.has(lowered)) return { ok: false, reason: 'Matched translator interface text' };
  if (/^(log in|sign up|try again|too many requests|rate limit|captcha)/i.test(output)) {
    return { ok: false, reason: 'Translator appears unavailable or rate-limited' };
  }
  if (output.length > 120) return { ok: false, reason: 'Unusually long result' };
  return { ok: true, translation: output };
}

export async function testLibreTranslate(signal?: AbortSignal) {
  const response = await loopbackFetch('/languages', { signal }, 5000);
  if (!response.ok) throw new Error(`LibreTranslate returned HTTP ${response.status}.`);
}

export async function translateWithLibreTranslate(text: string, source: string, target: string, signal?: AbortSignal) {
  const response = await loopbackFetch('/translate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      q: text,
      source: source || 'auto',
      target: target || 'en',
      format: 'text'
    }),
    signal
  });
  if (!response.ok) throw new Error(`LibreTranslate returned HTTP ${response.status}.`);
  const data = await response.json() as { translatedText?: unknown };
  return String(data.translatedText || '').trim();
}

function escapeHtml(text: string) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Translate a selection in place so LibreTranslate can use the surrounding
 * sentence, then return only the translated contents of the marked span.
 */
export async function translateSelectionWithLibreTranslate(
  selection: string,
  sentence: string,
  source: string,
  target: string,
  signal?: AbortSignal
) {
  const cleanSelection = selection.trim();
  const cleanSentence = sentence.trim();
  if (!cleanSelection) return '';

  let selectionStart = cleanSentence.indexOf(cleanSelection);
  if (selectionStart < 0) {
    selectionStart = cleanSentence.toLocaleLowerCase().indexOf(cleanSelection.toLocaleLowerCase());
  }

  const before = selectionStart >= 0 ? cleanSentence.slice(0, selectionStart) : `${cleanSentence} `;
  const selected = selectionStart >= 0
    ? cleanSentence.slice(selectionStart, selectionStart + cleanSelection.length)
    : cleanSelection;
  const after = selectionStart >= 0 ? cleanSentence.slice(selectionStart + cleanSelection.length) : '';
  const markerId = 'language-reader-selected-text';
  const contextualHtml = `<p>${escapeHtml(before)}<span id="${markerId}">${escapeHtml(selected)}</span>${escapeHtml(after)}</p>`;

  const response = await loopbackFetch('/translate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      q: contextualHtml,
      source: source || 'auto',
      target: target || 'en',
      format: 'html'
    }),
    signal
  });
  if (!response.ok) throw new Error(`LibreTranslate returned HTTP ${response.status}.`);
  const data = await response.json() as { translatedText?: unknown };
  const translatedHtml = String(data.translatedText || '').trim();
  if (!translatedHtml) return '';

  const document = new DOMParser().parseFromString(translatedHtml, 'text/html');
  const translatedSelection = document.getElementById(markerId)?.textContent?.trim();
  if (!translatedSelection) {
    throw new Error('LibreTranslate did not preserve the selected text marker.');
  }
  return translatedSelection;
}
