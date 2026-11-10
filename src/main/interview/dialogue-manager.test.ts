import { describe, expect, it } from 'vitest';
import type { AudioSource } from '../../shared/audio';
import { createDialogueManager, sourceSpeakerResolver, type CompletedUtterance } from './dialogue-manager';

// Интервьюер по умолчанию — системный звук (student), кандидат — микрофон (teacher).
const I: AudioSource = 'student';
const C: AudioSource = 'teacher';

function setup(options: { pause?: number; finalWaitMs?: number } = {}) {
  let clock = 0;
  let pause = options.pause ?? 900;
  let seq = 0;
  let eventSeq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const dm = createDialogueManager({
    now: () => clock,
    endPauseMs: () => pause,
    resolver: sourceSpeakerResolver(() => I),
    setTimer: (fn, ms) => {
      const id = ++seq;
      timers.set(id, { at: clock + ms, fn });
      return id;
    },
    clearTimer: (handle) => {
      timers.delete(handle as number);
    },
    ...(options.finalWaitMs === undefined ? {} : { finalWaitMs: options.finalWaitMs }),
  });
  const done: CompletedUtterance[] = [];
  let changes = 0;
  dm.onComplete((c) => done.push(c));
  dm.onChange(() => changes++);
  /** Двигает часы и по порядку срабатывают созревшие таймеры. */
  const at = (t: number) => {
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | null = null;
      for (const entry of timers) if (entry[1].at <= t && (!next || entry[1].at < next[1].at)) next = entry;
      if (!next) break;
      timers.delete(next[0]);
      clock = Math.max(clock, next[1].at);
      next[1].fn();
    }
    clock = t;
  };
  const voice = (source: AudioSource, speaking: boolean) => dm.onVoice({ source, speaking, ts: clock });
  const final = (source: AudioSource, text: string, id = `e${++eventSeq}`, ts = clock) => dm.onFinal({ id, speaker: source, text, ts });
  return { dm, done, at, voice, final, timers, setPause: (ms: number) => (pause = ms), changes: () => changes };
}

/** Фраза целиком: речь [from, to), финал через 100 мс после конца речи. */
function say(t: ReturnType<typeof setup>, source: AudioSource, text: string, from: number, to: number) {
  t.at(from);
  t.voice(source, true);
  t.at(to);
  t.voice(source, false);
  t.at(to + 100);
  t.final(source, text);
}

describe('sourceSpeakerResolver', () => {
  it('интервьюер — источник из настройки, читается на каждой реплике', () => {
    let source: AudioSource = 'student';
    const resolver = sourceSpeakerResolver(() => source);
    expect(resolver.role({ id: '1', speaker: 'student', text: 'а', ts: 0 })).toBe('interviewer');
    expect(resolver.role({ id: '2', speaker: 'teacher', text: 'а', ts: 0 })).toBe('candidate');
    source = 'teacher';
    expect(resolver.role({ id: '3', speaker: 'teacher', text: 'а', ts: 0 })).toBe('interviewer');
    expect(resolver.role({ id: '4', speaker: 'student', text: 'а', ts: 0 })).toBe('candidate');
  });
});

describe('DialogueManager: склейка финалов', () => {
  it('три финала интервьюера без тишины дольше паузы — одна реплика-вопрос', () => {
    const t = setup();
    t.voice(I, true);
    t.at(500);
    t.final(I, 'расскажите');
    t.at(1000);
    t.voice(I, false);
    t.at(1200);
    t.final(I, 'о своём');
    t.at(1500); // 500 мс тишины < 900: продолжение той же реплики
    t.voice(I, true);
    t.at(2500);
    t.voice(I, false);
    t.at(2600);
    t.final(I, 'последнем проекте');
    t.at(10_000);
    expect(t.dm.history().map((u) => [u.role, u.text, u.question])).toEqual([['interviewer', 'расскажите о своём последнем проекте', true]]);
    expect(t.done).toHaveLength(1);
  });

  it('повтор id заменяет текст; финал с ранним ts встаёт на своё место', () => {
    const t = setup();
    t.voice(I, true);
    t.at(100);
    t.final(I, 'расскажите о', 'a', 0);
    t.at(1000);
    t.voice(I, false);
    t.at(1100);
    t.final(I, 'проекте', 'c', 900);
    t.final(I, 'расскажите о самом сложном', 'a', 0);
    t.final(I, 'вашем', 'b', 500);
    t.at(5000);
    expect(t.dm.history().map((u) => u.text)).toEqual(['расскажите о самом сложном вашем проекте']);
  });

  it('пустой финал реплику не заводит', () => {
    const t = setup();
    t.final(I, '   ');
    t.at(10_000);
    expect(t.dm.history()).toEqual([]);
    expect(t.dm.pending()).toBeNull();
  });
});

describe('DialogueManager: конец реплики', () => {
  it('закрывается ровно через паузу тишины после финала, пришедшего после конца речи', () => {
    const t = setup();
    say(t, I, 'почему вы ушли с прошлой работы', 0, 1000);
    t.at(1899);
    expect(t.done).toEqual([]);
    expect(t.dm.pending()?.text).toBe('почему вы ушли с прошлой работы');
    t.at(1900);
    expect(t.done).toHaveLength(1);
    expect(t.done[0]!.utterance).toMatchObject({ role: 'interviewer', complete: true, question: true, startedAt: 0, endedAt: 1900 });
    expect(t.done[0]!.timings).toMatchObject({ endDetectMs: 900, sttMs: 100 });
    expect(typeof t.done[0]!.timings.classifyMs).toBe('number');
    expect(t.dm.pending()).toBeNull();
  });

  it('финал только до конца речи: пауза прошла — ждём финала; пришёл позже — закрытие сразу', () => {
    const t = setup();
    t.voice(I, true);
    t.at(300);
    t.final(I, 'почему вы выбрали нашу компанию');
    t.at(1000);
    t.voice(I, false);
    t.at(2100);
    expect(t.done).toEqual([]);
    t.final(I, 'именно');
    expect(t.done).toHaveLength(1);
    expect(t.done[0]!.utterance.text).toBe('почему вы выбрали нашу компанию именно');
    expect(t.done[0]!.timings).toMatchObject({ endDetectMs: 1100, sttMs: 1100 });
  });

  it('финала после конца речи нет — закрывается через finalWaitMs тем, что есть; sttMs null', () => {
    const t = setup();
    t.voice(I, true);
    t.at(300);
    t.final(I, 'почему вы выбрали нашу компанию');
    t.at(1000);
    t.voice(I, false);
    t.at(4999);
    expect(t.done).toEqual([]);
    t.at(5000);
    expect(t.done).toHaveLength(1);
    expect(t.done[0]!.timings).toMatchObject({ endDetectMs: 4000, sttMs: null });
  });

  it('finalWaitMs можно задать', () => {
    const t = setup({ finalWaitMs: 2000 });
    t.voice(I, true);
    t.at(300);
    t.final(I, 'почему вы выбрали нашу компанию');
    t.at(1000);
    t.voice(I, false);
    t.at(3000);
    expect(t.done).toHaveLength(1);
  });

  it('пауза читается из настройки на каждом решении', () => {
    const t = setup();
    say(t, I, 'почему вы ушли с прошлой работы', 0, 1000);
    t.setPause(2000);
    t.at(2999);
    expect(t.done).toEqual([]);
    t.at(3000);
    expect(t.done).toHaveLength(1);
    expect(t.done[0]!.timings.endDetectMs).toBe(2000);
  });

  it('речь возобновилась до конца паузы — та же реплика дописывается', () => {
    const t = setup();
    say(t, I, 'какие задачи вы решали', 0, 1000);
    t.at(1800);
    t.voice(I, true);
    t.at(2500);
    t.voice(I, false);
    t.at(2600);
    t.final(I, 'в прошлой компании');
    t.at(3399);
    expect(t.done).toEqual([]);
    t.at(3400);
    expect(t.dm.history().map((u) => u.text)).toEqual(['какие задачи вы решали в прошлой компании']);
  });

  it('VAD о речи молчал (финал без событий голоса) — закрытие через паузу после финала', () => {
    const t = setup();
    t.at(100);
    t.final(I, 'почему вы ушли с прошлой работы');
    t.at(999);
    expect(t.done).toEqual([]);
    t.at(1000);
    expect(t.done).toHaveLength(1);
    expect(t.done[0]!.timings).toMatchObject({ endDetectMs: null, sttMs: null });
  });

  it('шум интервьюера после вопроса без финала: открытая реплика пустая и пропадает, вопрос остаётся последним', () => {
    const t = setup();
    say(t, I, 'расскажите о своём опыте', 0, 1000);
    t.at(1900);
    t.voice(I, true);
    expect(t.dm.pending()?.text).toBe('');
    t.at(2200);
    t.voice(I, false);
    t.at(10_000);
    expect(t.done).toHaveLength(1);
    expect(t.dm.pending()).toBeNull();
    expect(t.dm.lastQuestion()?.text).toBe('расскажите о своём опыте');
  });

  it('речь без единого финала: открытая реплика пропадает без события о конце', () => {
    const t = setup();
    t.voice(I, true);
    expect(t.dm.pending()).toMatchObject({ text: '', complete: false, endedAt: null });
    t.at(1000);
    t.voice(I, false);
    t.at(10_000);
    expect(t.done).toEqual([]);
    expect(t.dm.history()).toEqual([]);
    expect(t.dm.pending()).toBeNull();
  });
});

describe('DialogueManager: неполная реплика', () => {
  it('«расскажите как вы» не закрывается по паузе; без продолжения — question:false через 3 с', () => {
    const t = setup();
    say(t, I, 'расскажите как вы', 0, 1000);
    t.at(3999);
    expect(t.done).toEqual([]);
    expect(t.dm.pending()?.text).toBe('расскажите как вы');
    t.at(4000);
    expect(t.done.map((c) => [c.utterance.text, c.utterance.question])).toEqual([['расскажите как вы', false]]);
    expect(t.dm.lastQuestion()).toBeNull();
  });

  it('ожидание — 3 паузы, если это дольше 3 с', () => {
    const t = setup({ pause: 1500 });
    say(t, I, 'расскажите как вы', 0, 1000);
    t.at(5499);
    expect(t.done).toEqual([]);
    t.at(5500);
    expect(t.done).toHaveLength(1);
  });

  it('с продолжением — одна законченная реплика-вопрос', () => {
    const t = setup();
    say(t, I, 'расскажите как вы', 0, 1000);
    say(t, I, 'решали конфликт в команде', 2500, 3500);
    t.at(4399);
    expect(t.done).toEqual([]);
    t.at(4400);
    expect(t.done.map((c) => [c.utterance.text, c.utterance.question])).toEqual([['расскажите как вы решали конфликт в команде', true]]);
    expect(t.dm.lastQuestion()?.text).toBe('расскажите как вы решали конфликт в команде');
  });

  it('местоимение или «тоже» в конце — закрытие по обычной паузе, это вопрос', () => {
    const t = setup();
    say(t, I, 'вы работали с kafka тоже?', 0, 1000);
    t.at(1900);
    say(t, I, 'а чем занимались вы', 3000, 4000);
    t.at(4900);
    expect(t.done.map((c) => [c.utterance.text, c.utterance.question])).toEqual([['вы работали с kafka тоже?', true], ['а чем занимались вы', true]]);
  });

  it('короткий вопрос «Почему?», «Представьтесь, пожалуйста» — законченный вопрос по обычной паузе', () => {
    const t = setup();
    say(t, I, 'Почему?', 0, 1000);
    t.at(1900);
    say(t, I, 'Представьтесь, пожалуйста', 3000, 4000);
    t.at(4900);
    expect(t.done.map((c) => [c.utterance.text, c.utterance.question])).toEqual([['Почему?', true], ['Представьтесь, пожалуйста', true]]);
  });

  it('просьба HR в конце реплики после приветствия — вопрос', () => {
    const t = setup();
    say(t, I, 'здравствуйте меня зовут анна расскажите о себе', 0, 3000);
    t.at(3900);
    expect(t.dm.lastQuestion()?.text).toBe('здравствуйте меня зовут анна расскажите о себе');
  });

  it('неполная реплика кандидата закрывается по обычной паузе', () => {
    const t = setup();
    say(t, C, 'да и', 0, 1000);
    t.at(1900);
    expect(t.done.map((c) => c.utterance.role)).toEqual(['candidate']);
  });
});

describe('DialogueManager: перебивание', () => {
  it('кандидат заговорил при открытой реплике интервьюера с текстом — она закрывается сразу', () => {
    const t = setup();
    t.voice(I, true);
    t.at(500);
    t.final(I, 'почему вы ушли с прошлой работы');
    t.at(800);
    t.voice(C, true);
    expect(t.done).toHaveLength(1);
    expect(t.done[0]!.utterance).toMatchObject({ role: 'interviewer', question: true, endedAt: 800 });
    expect(t.done[0]!.timings.endDetectMs).toBeNull();
    expect(t.dm.pending()).toBeNull();
  });

  it('у открытой реплики интервьюера ещё нет текста — кандидат её не закрывает', () => {
    const t = setup();
    t.voice(I, true);
    t.at(300);
    t.voice(C, true);
    expect(t.done).toEqual([]);
    expect(t.dm.pending()).not.toBeNull();
  });
});

describe('DialogueManager: последний вопрос, роли, история', () => {
  function dialogue() {
    const t = setup();
    say(t, I, 'почему вы ушли с прошлой работы', 0, 1000);
    say(t, C, 'какие задачи вы там решали', 3000, 4000);
    say(t, I, 'понятно спасибо большое за ответ', 6000, 7000);
    t.at(10_000);
    return t;
  }

  it('кандидатские и невопросительные реплики последний вопрос не меняют', () => {
    const t = dialogue();
    expect(t.dm.history().map((u) => [u.role, u.question])).toEqual([
      ['interviewer', true],
      ['candidate', false],
      ['interviewer', false],
    ]);
    expect(t.dm.lastQuestion()?.text).toBe('почему вы ушли с прошлой работы');
  });

  it('setRole меняет роль законченной реплики и пересчитывает вопрос', () => {
    const t = dialogue();
    const [first, second] = t.dm.history();
    const before = t.changes();
    expect(t.dm.setRole(second!.id, 'interviewer')).toBe(true);
    expect(t.changes()).toBeGreaterThan(before);
    expect(t.dm.history()[1]).toMatchObject({ role: 'interviewer', question: true });
    expect(t.dm.lastQuestion()?.text).toBe('какие задачи вы там решали');
    expect(t.dm.setRole(second!.id, 'candidate')).toBe(true);
    expect(t.dm.setRole(first!.id, 'candidate')).toBe(true);
    expect(t.dm.history()[0]).toMatchObject({ role: 'candidate', question: false });
    expect(t.dm.lastQuestion()).toBeNull();
    expect(t.dm.setRole('нет-такой', 'interviewer')).toBe(false);
  });

  it('pending — только открытая реплика интервьюера', () => {
    const t = setup();
    t.voice(C, true);
    t.at(100);
    t.final(C, 'я работал в команде');
    expect(t.dm.pending()).toBeNull();
    t.voice(I, true);
    expect(t.dm.pending()).toMatchObject({ role: 'interviewer', complete: false });
  });

  it('история по времени начала и не длиннее 200', () => {
    const t = setup();
    for (let i = 0; i < 205; i++) say(t, i % 2 ? C : I, `реплика номер ${i} готова`, i * 10_000, i * 10_000 + 1000);
    t.at(3_000_000);
    const history = t.dm.history();
    expect(history).toHaveLength(200);
    expect(history[0]!.text).toBe('реплика номер 5 готова');
    expect(history.at(-1)!.text).toBe('реплика номер 204 готова');
    const starts = history.map((u) => u.startedAt);
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
  });

  it('reset чистит всё и снимает таймеры', () => {
    const t = dialogue();
    say(t, I, 'расскажите как вы', 12_000, 13_000);
    expect(t.timers.size).toBeGreaterThan(0);
    t.dm.reset();
    expect(t.timers.size).toBe(0);
    expect(t.dm.history()).toEqual([]);
    expect(t.dm.lastQuestion()).toBeNull();
    expect(t.dm.pending()).toBeNull();
    t.at(100_000);
    expect(t.done).toHaveLength(3);
  });

  it('после dispose события не принимаются и не рассылаются', () => {
    const t = setup();
    t.dm.dispose();
    say(t, I, 'почему вы ушли с прошлой работы', 0, 1000);
    t.at(10_000);
    expect(t.done).toEqual([]);
    expect(t.timers.size).toBe(0);
  });
});
