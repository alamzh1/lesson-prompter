// Словарь терминов профиля: слова, которые распознавание должно узнавать (названия, фамилии, термины предмета).
export const MAX_TERMS = 30;
export const MAX_TERM_LENGTH = 40;
/** Deepgram принимает до 500 токенов на запрос; кириллица — около токена на два знака. */
export const MAX_TOTAL_LENGTH = 800;

/** Из текста поля: термины делят строки, запятые и точки с запятой. */
export function parseVocabulary(text: string): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  let total = 0;
  for (const raw of text.split(/[\n,;]+/)) {
    const term = raw.trim().replace(/\s+/g, ' ').slice(0, MAX_TERM_LENGTH).trim();
    const key = term.toLowerCase();
    if (term === '' || seen.has(key)) continue;
    if (terms.length >= MAX_TERMS || total + term.length > MAX_TOTAL_LENGTH) break;
    seen.add(key);
    terms.push(term);
    total += term.length;
  }
  return terms;
}
