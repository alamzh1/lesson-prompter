// Локальная проверка готовой реплики: без второго вызова модели. Ловит то, на что жаловался пользователь
// («На экране открыт ChatGPT…»), потерянную компанию из вопроса и числа, которых нет в данных. Чистый модуль.

import { type CandidateProfile } from './interview';

export interface ReplyCheck {
  /** Без маркера нехватки и без обёртки в кавычки. */
  text: string;
  /** Модель поставила маркер: данных в профиле не хватило. */
  insufficient: boolean;
  /** Начало ответа — комментарий о вопросе или совет, а не реплика. */
  meta: boolean;
  /** Компания из профиля, названная в вопросе, но не упомянутая в ответе. */
  missingCompany: string | null;
  /** Числа из ответа, которых нет ни в одном источнике. */
  unsupportedNumbers: string[];
}

const LETTERS: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p',
  р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

/** GigaAM пишет только кириллицей: «DERUFA» в профиле и «деруфе» в расшифровке сводятся к одному виду. */
export function transliterate(text: string): string {
  return Array.from(text.toLowerCase(), (ch) => LETTERS[ch] ?? ch).join('');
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

const tokens = (text: string): string[] => transliterate(text).split(/[^a-z0-9]+/).filter((w) => w !== '');
// Правовая форма и общие слова в названии ничего не говорят о компании.
const GENERIC = new Set(['ooo', 'oao', 'zao', 'pao', 'ao', 'ip', 'llc', 'inc', 'ltd', 'gmbh', 'corp', 'company', 'group', 'kompaniya', 'gruppa', 'the']);
/** Основа: падеж меняет одну-две последние буквы («деруфа» → «деруфе»), но не меньше 4 букв. */
const stem = (word: string): string => (word.length <= 4 ? word : word.slice(0, Math.max(4, word.length - 2)));
const mentions = (words: string[], company: string): boolean =>
  tokens(company)
    .filter((t) => t.length >= 3 && !GENERIC.has(t))
    .some((t) => words.some((w) => (t.length < 4 ? w === t : w.startsWith(stem(t)))));

// Суммы с разрядами через пробел («1 500 000»), дроби, проценты. Цифра внутри слова (B2B) — не число.
const NUMBER = /(?<![\p{L}\d])(\d{1,3}(?:[  ]\d{3})+|\d+(?:[.,]\d+)?)(?![\d\p{L}])(\s?%)?/gu;
const numberKey = (n: string) => n.replace(/[  ]/g, '').replace(',', '.');
const numbersIn = (text: string) => Array.from(text.matchAll(NUMBER), (m) => ({ raw: m[1]!, percent: m[2] !== undefined }));

function candidateText(c: CandidateProfile): string {
  return [c.name, c.targetRole, c.education, c.skills, c.projects, c.techStack, c.salary, c.relocation, c.unconfirmed, c.resumeText, ...c.experience.flatMap((w) => [w.company, w.role, w.period, w.duties, w.results])].join('\n');
}

/**
 * sources — всё, что модель видела: контекст, конспект, история. Профиль и вопрос добавляются сами.
 * Противоречие по смыслу локально не проверяется: на это нужен второй вызов модели.
 */
export function checkReply(raw: string, question: string, candidate: CandidateProfile, sources: string): ReplyCheck {
  const insufficient = raw.match(MARKER) !== null;
  let text = unwrap(raw.replace(MARKER, ' '));
  // «[мало данных]: …», «[мало данных] — …»: знак после маркера не часть реплики.
  if (insufficient) text = unwrap(text.replace(/^[\s:—–-]+/u, ''));

  const head = text.slice(0, META_WINDOW);
  const isMeta = META_PATTERNS.some((p) => p.test(head));

  const questionWords = tokens(question);
  const replyWords = tokens(text);
  const company = candidate.experience.map((w) => w.company.trim()).find((name) => name !== '' && mentions(questionWords, name) && !mentions(replyWords, name));

  const known = new Set(numbersIn(`${sources}\n${question}\n${candidateText(candidate)}`).map((n) => numberKey(n.raw)));
  const unsupported: string[] = [];
  for (const n of numbersIn(text)) {
    const shown = n.percent ? `${n.raw}%` : n.raw;
    if (!known.has(numberKey(n.raw)) && !unsupported.includes(shown)) unsupported.push(shown);
  }

  return { text, insufficient, meta: isMeta, missingCompany: company ?? null, unsupportedNumbers: unsupported };
}
