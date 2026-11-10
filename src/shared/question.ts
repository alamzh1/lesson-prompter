// Классификатор вопросов по локальным правилам, без второго вызова модели. Чистый: его зовут main и тесты.
// Расшифровка приходит без знаков и с ошибками регистра (GigaAM), поэтому правила опираются на слова, а не на «?».

import { MIN_QUESTION_WORDS } from './interview';

// Распознавание ставит «?» не всегда, особенно в начале фразы: страхуемся вопросительными словами.
const QUESTION_START = /^(как|какой|какая|какое|какие|каков|что|чего|чем|кто|кого|кому|где|куда|откуда|когда|зачем|почему|отчего|сколько|можно ли|правда ли|разве|ли|what|why|how|when|where|who|which|can|could|should|is|are|do|does|did)(?=[\s,]|$)/iu;
// G02: ученик начинает вопрос с «а», «ну», «скажите» — первое слово уже не вопросительное.
// «так как» — союз «потому что»: «так» перед «как» частицей не считается.
const LESSON_PARTICLES = /^(?:(?:а|и|ну|так(?!\s+как(?=[\s,]|$))|хорошо|скажите|скажи)(?:[\s,.!:;—-]+|$))+/iu;
const LESSON_REQUESTS = /^(расскажи|расскажите|объясни|объясните)(?=[\s,.!?]|$)/iu;
// «ну что ж», «ну что, начнём» — зачин, а не вопрос.
const WHAT_IDIOM = /^что(?:[\s,]+ж(?=[\s,.!…]|$)|[\s,]+(?:начн|начин|поехал|давай|продолж|приступ|пойд|идём|идем))/iu;

/** Режим урока: прежнее правило плюс ведущие частицы и просьбы «расскажите, объясните». */
export function looksLikeQuestion(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.endsWith('?')) return true;
  const rest = trimmed.replace(LESSON_PARTICLES, '');
  if (WHAT_IDIOM.test(rest)) return false;
  if (QUESTION_START.test(trimmed)) return true;
  return rest !== '' && (QUESTION_START.test(rest) || LESSON_REQUESTS.test(rest));
}

/** Нижний регистр, без знаков и лишних пробелов; ё = е. Ключ для «на это уже отвечали». */
export function normalizeQuestion(text: string): string {
  return text
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const words = (text: string): string[] => {
  const normalized = normalizeQuestion(text);
  return normalized === '' ? [] : normalized.split(' ');
};

// Вежливые слова и связки, после которых HR задаёт вопрос: «спасибо понятно а почему вы ушли».
const FILLERS = new Set([
  'а', 'и', 'ну', 'так', 'вот', 'хорошо', 'отлично', 'понятно', 'ясно', 'спасибо', 'окей', 'ок', 'ладно', 'супер', 'класс', 'здорово',
  'замечательно', 'прекрасно', 'интересно', 'пожалуйста', 'тогда', 'теперь', 'дальше', 'далее',
  'so', 'and', 'ok', 'okay', 'well', 'now', 'alright', 'great', 'thanks', 'thank', 'you', 'please', 'right',
]);
const QUESTION_WORDS = new Set([
  'как', 'какой', 'какая', 'какое', 'какие', 'каким', 'какими', 'каких', 'каком', 'какую', 'какого', 'какому', 'каков', 'какова', 'каково', 'каковы',
  'что', 'чего', 'чем', 'чему', 'кто', 'кого', 'кому', 'кем', 'где', 'куда', 'откуда', 'когда', 'зачем', 'почему', 'отчего', 'сколько', 'насколько',
  'чей', 'чья', 'чье', 'чьи', 'разве', 'неужели', 'ли', 'можете', 'могли', 'можно',
  'what', 'why', 'how', 'when', 'where', 'who', 'whom', 'whose', 'which', 'can', 'could', 'would', 'will', 'should',
  'is', 'are', 'was', 'were', 'do', 'does', 'did', 'have', 'has',
]);
// Просьбы HR: «Расскажите о себе» — вопрос, хотя вопросительного слова нет.
const HR_REQUESTS = new Set([
  'расскажите', 'расскажи', 'опишите', 'опиши', 'приведите', 'приведи', 'объясните', 'объясни', 'поделитесь', 'поделись', 'назовите', 'назови',
  'перечислите', 'перечисли', 'скажите', 'скажи', 'представьтесь', 'представься', 'поясните', 'поясни', 'уточните', 'уточни',
  'tell', 'describe', 'explain', 'share', 'name', 'list', 'give', 'walk', 'introduce', 'elaborate',
]);
const PREPOSITIONS = new Set(['в', 'во', 'на', 'с', 'со', 'о', 'об', 'обо', 'по', 'за', 'для', 'из', 'от', 'до', 'при', 'к', 'ко', 'у', 'про', 'через', 'над', 'под', 'перед', 'между', 'без', 'in', 'on', 'at', 'for', 'with', 'about', 'of', 'to', 'from', 'by']);

const asksAt = (list: string[], i: number): boolean => {
  const word = list[i];
  if (word === undefined) return false;
  if (QUESTION_WORDS.has(word) || HR_REQUESTS.has(word)) return true;
  // «в каком году», «о чём вы»: предлог перед вопросительным словом.
  if (PREPOSITIONS.has(word) && QUESTION_WORDS.has(list[i + 1] ?? '')) return true;
  // «были ли у вас»: частица «ли» вторым словом.
  return list[i + 1] === 'ли';
};

// Внутри фразы «что, как, когда, где» чаще союзы («я понял что вы…»), поэтому в хвосте ищем только слова, которые союзами не бывают.
const TAIL_QUESTION_WORDS = new Set([
  'почему', 'зачем', 'отчего', 'сколько', 'насколько', 'каков', 'какова', 'каково', 'каковы', 'разве', 'неужели',
  'какой', 'какая', 'какое', 'какие', 'каким', 'какими', 'каких', 'каком', 'какую', 'какого', 'какому',
]);
const TAIL_AFTER_PREPOSITION = new Set(['что', 'чего', 'чем', 'чему', 'кем', 'кого', 'кому']);
// «как вы», «чем вы» — вопрос; «как аналитик» — нет.
const TAIL_BEFORE_YOU = new Set(['как', 'чем']);
const YOU = new Set(['вы', 'ты']);
// Английские «name», «list», «give» внутри фразы — обычные слова («my name is…»): в хвосте только русские просьбы.
const TAIL_HR_REQUESTS = new Set([...HR_REQUESTS].filter((w) => /\p{Script=Cyrillic}/u.test(w)));

/** Вопрос внутри или в конце реплики: «здравствуйте меня зовут анна расскажите о себе», «давайте начнём почему вы ушли». */
const asksInTail = (list: string[], i: number): boolean => {
  const word = list[i]!;
  const next = list[i + 1] ?? '';
  // «так как» — союз, за ним вопроса нет.
  if (list[i - 1] === 'так' && word === 'как') return false;
  if (TAIL_HR_REQUESTS.has(word) || TAIL_QUESTION_WORDS.has(word)) return true;
  if (PREPOSITIONS.has(word) && (TAIL_AFTER_PREPOSITION.has(next) || TAIL_QUESTION_WORDS.has(next))) return true;
  if (TAIL_BEFORE_YOU.has(word) && YOU.has(next)) return true;
  return next === 'ли';
};

/** «ну что ж», «ну что начнём», «так как …» — зачин или союз, а не вопрос. */
const opensWithoutAsking = (list: string[], i: number): boolean => {
  const word = list[i];
  const next = list[i + 1] ?? '';
  if (word === 'так' && next === 'как') return true;
  return word === 'что' && WHAT_IDIOM.test(`что ${next}`);
};

/** Вопрос интервьюера: «?» в конце, вопросительное слово или просьба HR после вежливых слов, вопрос в хвосте реплики. */
export function isInterviewQuestion(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === '') return false;
  if (/\?["»”')\s]*$/u.test(trimmed)) return true;
  const list = words(trimmed);
  let start = 0;
  while (start < list.length && FILLERS.has(list[start]!) && !HR_REQUESTS.has(list[start]!) && !opensWithoutAsking(list, start)) start++;
  if (opensWithoutAsking(list, start)) start += 2;
  else if (asksAt(list, start)) return true;
  // «я понял вы работали в деруфе а какие задачи там были»: после «а» — любое вопросительное слово.
  for (let i = start + 1; i < list.length - 1; i++) if (list[i] === 'а' && asksAt(list, i + 1)) return true;
  for (let i = start + 1; i < list.length; i++) if (asksInTail(list, i)) return true;
  return false;
}

// Слова, на которых фраза не кончается: предлог, союз, вопросительное слово. Местоимения и «тоже» фразу кончают: «чем занимались вы».
const DANGLING_QUESTION_WORDS = new Set([
  'как', 'какой', 'какая', 'какое', 'какие', 'каким', 'каких', 'каком', 'какую', 'какого', 'почему', 'зачем', 'где', 'куда', 'кто', 'сколько', 'чем', 'чего', 'что', 'когда',
  'how', 'what', 'why', 'which', 'when', 'where', 'who',
]);
const DANGLING = new Set([
  ...PREPOSITIONS,
  ...DANGLING_QUESTION_WORDS,
  'и', 'а', 'но', 'или', 'либо', 'чтобы', 'если', 'потому', 'поэтому', 'который', 'которая', 'которое', 'которые', 'которых', 'ли', 'то',
  'and', 'or', 'but', 'that', 'if',
]);
// Артикль без существительного («tell me about the») — тоже обрыв.
const ARTICLES = new Set(['the', 'a', 'an']);
// «расскажите как вы»: после вопросительного слова прозвучало только подлежащее, сказуемого ещё нет.
const PRONOUNS = new Set(['я', 'ты', 'вы', 'мы', 'он', 'она', 'оно', 'они', 'i', 'you', 'we', 'they', 'he', 'she']);

/**
 * Реплика оборвана, ждём продолжения: последнее слово — союз, предлог, вопросительное слово, или вопросительное слово + местоимение;
 * короче MIN_QUESTION_WORDS слов — тоже, кроме короткого вопроса со знаком («Почему?») или просьбы HR («Представьтесь, пожалуйста»).
 */
export function isIncompleteUtterance(text: string): boolean {
  const list = words(text);
  const last = list[list.length - 1];
  if (last === undefined) return true;
  const dangling = DANGLING.has(last) || ARTICLES.has(last);
  if (list.length < MIN_QUESTION_WORDS) {
    if (/\?["»”')\s]*$/u.test(text.trim())) return false;
    return dangling || !list.some((w) => HR_REQUESTS.has(w));
  }
  if (dangling) return true;
  return PRONOUNS.has(last) && DANGLING_QUESTION_WORDS.has(list[list.length - 2] ?? '');
}
