// Локальная проверка готового ответа: без второго вызова модели. Ловит то, на что жаловался пользователь
// («На экране открыт ChatGPT…»), и числа, которых нет ни в конспекте, ни в разговоре. Чистый модуль.

export interface ReplyCheck {
  /** Без маркера нехватки и без обёртки в кавычки. */
  text: string;
  /** Модель поставила маркер: данных в конспекте не хватило. */
  insufficient: boolean;
  /** Начало ответа — комментарий о вопросе или совет, а не реплика. */
  meta: boolean;
  /** Числа из ответа, которых нет ни в одном источнике. */
  unsupportedNumbers: string[];
}

// Начало предложения: шаблон не должен срабатывать на «экран» посреди обычного рассказа.
const S = '(?:^|[.!?…:;]\\s*|\\n\\s*)';
const meta = (body: string) => new RegExp(`${S}(?:${body})(?![\\p{L}])`, 'iu');
export const META_PATTERNS: readonly RegExp[] = [
  meta('на экране'),
  meta('ошибок\\s+(?:в\\s+)?(?:самом\\s+)?(?:вопросе|интерфейсе|тексте|расшифровке|транскрипции)'),
  meta('подготовка к ответу'),
  meta('опирайтесь на'),
  meta('можно ответить(?: так)?'),
  meta('рекомендую'),
  meta('готовая реплика'),
  meta('вопрос (?:hr|интервьюера|рекрутера) касается'),
  meta('кандидат(?:у)? (?:может|стоит|следует|нужно|должен)'),
  meta('предлагаю ответить'),
  meta('вот (?:готовый|возможный|вариант) ответ'),
  // R05.3: ответ о себе как о модели, а не фраза человека.
  meta('как (?:ии|ai|языковая модель|искусственный интеллект|ассистент)'),
];
const META_WINDOW = 200;

const MARKER = /\[\s*мало\s+данных\s*\]/giu;
const QUOTE_PAIRS: readonly [string, string][] = [['«', '»'], ['"', '"'], ['“', '”'], ['„', '“'], ["'", "'"]];

/** Снимает кавычки вокруг всего ответа, но не вокруг названия внутри: «DERUFA» и «Яндекс» остаются. */
function unwrap(text: string): string {
  let t = text.trim();
  for (let changed = true; changed && t.length >= 2; ) {
    changed = false;
    for (const [open, close] of QUOTE_PAIRS) {
      const inner = t.slice(1, -1);
      if (t.startsWith(open) && t.endsWith(close) && !inner.includes(open) && !inner.includes(close)) {
        t = inner.trim();
        changed = true;
        break;
      }
    }
  }
  return t;
}

// Суммы с разрядами через пробел («1 500 000»), дроби, проценты. Цифра внутри слова (B2B) — не число.
const NUMBER = /(?<![\p{L}\d])(\d{1,3}(?:[  ]\d{3})+|\d+(?:[.,]\d+)?)(?![\d\p{L}])(\s?%)?/gu;
const numberKey = (n: string) => n.replace(/[  ]/g, '').replace(',', '.');
const numbersIn = (text: string) => Array.from(text.matchAll(NUMBER), (m) => ({ raw: m[1]!, percent: m[2] !== undefined }));

/**
 * sources — всё, что модель видела: конспект, разговор, прежние ответы. Вопрос добавляется сам.
 * Противоречие по смыслу локально не проверяется: на это нужен второй вызов модели.
 */
export function checkReply(raw: string, question: string, sources: string): ReplyCheck {
  const insufficient = raw.match(MARKER) !== null;
  let text = unwrap(raw.replace(MARKER, ' '));
  // «[мало данных]: …», «[мало данных] — …»: знак после маркера не часть реплики.
  if (insufficient) text = unwrap(text.replace(/^[\s:—–-]+/u, ''));

  const head = text.slice(0, META_WINDOW);
  const isMeta = META_PATTERNS.some((p) => p.test(head));

  const known = new Set(numbersIn(`${sources}\n${question}`).map((n) => numberKey(n.raw)));
  const unsupported: string[] = [];
  for (const n of numbersIn(text)) {
    const shown = n.percent ? `${n.raw}%` : n.raw;
    if (!known.has(numberKey(n.raw)) && !unsupported.includes(shown)) unsupported.push(shown);
  }

  return { text, insufficient, meta: isMeta, unsupportedNumbers: unsupported };
}
