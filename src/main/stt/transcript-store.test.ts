import { describe, expect, it } from 'vitest';
import type { SttEvent } from '../../shared/stt';
import { createTranscriptStore, TRANSCRIPT_WINDOW_MS } from './transcript-store';

const MIN = 60_000;
const reply = (id: string, ts: number, text = id, speaker: SttEvent['speaker'] = 'student'): SttEvent => ({ id, speaker, text, ts });

function setup(start = 100 * MIN) {
  let time = start;
  const store = createTranscriptStore({ now: () => time });
  return { store, at: (t: number) => (time = t) };
}

describe('TranscriptStore', () => {
  it('окно ровно 30 минут', () => {
    expect(TRANSCRIPT_WINDOW_MS).toBe(30 * MIN);
  });

  it('хранит реплики 30 минут: старше — выпадает при добавлении и при чтении', () => {
    const { store, at } = setup();
    store.add(reply('old', 100 * MIN));
    at(129 * MIN);
    store.add(reply('fresh', 129 * MIN));
    expect(store.all().map((r) => r.id)).toEqual(['old', 'fresh']);
    at(130 * MIN + 1);
    expect(store.all().map((r) => r.id)).toEqual(['fresh']);
    at(160 * MIN);
    expect(store.recent(5)).toEqual([]);
  });

  it('реплика возрастом ровно 30 минут ещё в окне', () => {
    const { store, at } = setup();
    store.add(reply('edge', 100 * MIN));
    at(130 * MIN);
    expect(store.all()).toHaveLength(1);
  });

  it('буфер не растёт бесконечно даже за одну минуту: самые старые уходят', () => {
    const { store } = setup();
    for (let i = 0; i < 20_000; i++) store.add(reply(`r${i}`, 100 * MIN));
    const all = store.all();
    expect(all.length).toBeLessThanOrEqual(5000);
    expect(all.at(-1)?.id).toBe('r19999');
  });

  it('тот же id заменяет текст, а не добавляет реплику', () => {
    const { store } = setup();
    store.add(reply('a', 100 * MIN, 'так'));
    store.add(reply('a', 100 * MIN, 'так и есть'));
    expect(store.all().map((r) => r.text)).toEqual(['так и есть']);
  });

  it('порядок — по времени речи, даже если реплика пришла позже: буфер после обрыва', () => {
    const { store } = setup();
    store.add(reply('later', 100 * MIN + 5000));
    store.add(reply('earlier', 100 * MIN + 1000));
    expect(store.all().map((r) => r.id)).toEqual(['earlier', 'later']);
  });

  it('recent(n) — последние n в порядке речи', () => {
    const { store } = setup();
    ['a', 'b', 'c'].forEach((id, i) => store.add(reply(id, 100 * MIN + i)));
    expect(store.recent(2).map((r) => r.id)).toEqual(['b', 'c']);
    expect(store.recent(0)).toEqual([]);
  });

  it('снаружи хранилище не изменить: all отдаёт копии', () => {
    const { store } = setup();
    store.add(reply('a', 100 * MIN, 'текст'));
    store.all()[0]!.text = 'чужое';
    expect(store.all()[0]!.text).toBe('текст');
  });

  it('lastStudentQuestion: последний вопрос ученика, реплики преподавателя и утверждения не считаются', () => {
    const { store } = setup();
    expect(store.lastStudentQuestion()).toBeNull();
    store.add(reply('s1', 100 * MIN + 1, 'Сколько будет два плюс два?'));
    store.add(reply('s2', 100 * MIN + 2, 'Понятно, спасибо.'));
    store.add(reply('t1', 100 * MIN + 3, 'А почему так?', 'teacher'));
    expect(store.lastStudentQuestion()?.id).toBe('s1');
    store.add(reply('s3', 100 * MIN + 4, 'What is a fraction?'));
    expect(store.lastStudentQuestion()?.id).toBe('s3');
  });

  it('lastStudentQuestion без знака вопроса: по начальному вопросительному слову', () => {
    const { store } = setup();
    store.add(reply('s1', 100 * MIN + 1, 'как решить это уравнение'));
    expect(store.lastStudentQuestion()?.id).toBe('s1');
    store.add(reply('s2', 100 * MIN + 2, 'Какао остыло.'));
    expect(store.lastStudentQuestion()?.id).toBe('s1');
    store.add(reply('s3', 100 * MIN + 3, 'why does it work'));
    expect(store.lastStudentQuestion()?.id).toBe('s3');
  });

  it('G02: вопрос с «а / ну» в начале и просьба «расскажите» — тоже вопрос ученика', () => {
    const { store } = setup();
    store.add(reply('s1', 100 * MIN + 1, 'а почему дробь не сокращается'));
    expect(store.lastStudentQuestion()?.id).toBe('s1');
    store.add(reply('s2', 100 * MIN + 2, 'ну понятно'));
    expect(store.lastStudentQuestion()?.id).toBe('s1');
    store.add(reply('s3', 100 * MIN + 3, 'Расскажите ещё раз про знаменатель'));
    expect(store.lastStudentQuestion()?.id).toBe('s3');
  });

  it('«так как …», «ну что ж», «ну что, начнём» — не вопрос ученика', () => {
    const { store } = setup();
    store.add(reply('s1', 100 * MIN + 1, 'почему дробь не сокращается'));
    store.add(reply('s2', 100 * MIN + 2, 'так как знаменатель общий'));
    store.add(reply('s3', 100 * MIN + 3, 'ну что ж'));
    store.add(reply('s4', 100 * MIN + 4, 'ну что, начнём'));
    expect(store.lastStudentQuestion()?.id).toBe('s1');
  });

  it('вопрос старше 30 минут не возвращается, clear очищает', () => {
    const { store, at } = setup();
    store.add(reply('s1', 100 * MIN, 'Почему?'));
    at(131 * MIN);
    expect(store.lastStudentQuestion()).toBeNull();
    at(100 * MIN);
    store.add(reply('s2', 100 * MIN, 'Почему?'));
    store.clear();
    expect(store.all()).toEqual([]);
    expect(store.lastStudentQuestion()).toBeNull();
  });
});
