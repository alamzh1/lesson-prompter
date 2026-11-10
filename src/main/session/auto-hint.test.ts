import { describe, expect, it } from 'vitest';
import type { SttEvent } from '../../shared/stt';
import { AUTO_HINT_COOLDOWN_MS, AUTO_HINT_SESSION_LIMIT, createAutoHint } from './auto-hint';

const question = (id: string, text = 'Почему дробь не сокращается?', ts?: number, speaker: SttEvent['speaker'] = 'student'): SttEvent => ({ id, speaker, text, ts: ts ?? 0 });

function setup(overrides: { enabled?: boolean; active?: boolean; result?: string | null } = {}) {
  let now = 1_000_000;
  const asked: string[] = [];
  const auto = createAutoHint({
    enabled: () => overrides.enabled ?? true,
    sessionActive: () => overrides.active ?? true,
    now: () => now,
    request: (text) => {
      asked.push(text);
      return overrides.result === undefined ? `h${asked.length}` : overrides.result;
    },
  });
  return {
    auto,
    asked,
    at: (ts?: number) => ts ?? now,
    advance: (ms: number) => {
      now += ms;
    },
    time: () => now,
  };
}

describe('автоподсказка', () => {
  it('выключена — запросов нет', () => {
    const { auto, asked, time } = setup({ enabled: false });
    auto.onFinal(question('a', undefined, time()));
    expect(asked).toEqual([]);
  });

  it('вне сеанса запросов нет', () => {
    const { auto, asked, time } = setup({ active: false });
    auto.onFinal(question('a', undefined, time()));
    expect(asked).toEqual([]);
  });

  it('только вопрос и только ученика', () => {
    const { auto, asked, time } = setup();
    auto.onFinal(question('t', 'Почему дробь не сокращается?', time(), 'teacher'));
    auto.onFinal(question('s', 'Я понял, спасибо большое.', time()));
    expect(asked).toEqual([]);
    auto.onFinal(question('q', 'Почему дробь не сокращается?', time()));
    expect(asked).toEqual(['Почему дробь не сокращается?']);
  });

  it('G02: «а почему…» и «объясните…» ученика запускают автоподсказку', () => {
    const { auto, asked, advance, time } = setup();
    auto.onFinal(question('a', 'а почему дробь не сокращается', time()));
    advance(AUTO_HINT_COOLDOWN_MS);
    auto.onFinal(question('b', 'объясните последний шаг', time()));
    expect(asked).toEqual(['а почему дробь не сокращается', 'объясните последний шаг']);
  });

  it('«так как …» и «ну что, начнём» ученика автоподсказку не запускают', () => {
    const { auto, asked, advance, time } = setup();
    auto.onFinal(question('a', 'так как знаменатель общий складываем числители', time()));
    advance(AUTO_HINT_COOLDOWN_MS);
    auto.onFinal(question('b', 'ну что, начнём', time()));
    advance(AUTO_HINT_COOLDOWN_MS);
    auto.onFinal(question('c', 'ну что ж давайте дальше', time()));
    expect(asked).toEqual([]);
  });

  it('односложный вопрос денег не тратит', () => {
    const { auto, asked, time } = setup();
    auto.onFinal(question('a', 'Что?', time()));
    expect(asked).toEqual([]);
  });

  it('пауза от повторов: вопрос в паузе отбрасывается, а не копится на потом', () => {
    const { auto, asked, advance, time } = setup();
    auto.onFinal(question('a', 'Почему дробь не сокращается?', time()));
    advance(AUTO_HINT_COOLDOWN_MS - 1);
    auto.onFinal(question('b', 'Как найти общий знаменатель?', time()));
    expect(asked).toHaveLength(1);
    advance(1);
    expect(asked, 'само по себе ничего не срабатывает').toHaveLength(1);
    auto.onFinal(question('c', 'Как найти общий знаменатель?', time()));
    expect(asked).toHaveLength(2);
  });

  it('та же реплика и тот же текст повторно не срабатывают', () => {
    const { auto, asked, advance, time } = setup();
    auto.onFinal(question('a', 'Почему дробь не сокращается?', time()));
    advance(AUTO_HINT_COOLDOWN_MS * 2);
    auto.onFinal(question('a', 'Почему дробь не сокращается?', time()));
    auto.onFinal(question('b', 'почему  дробь не сокращается', time()));
    expect(asked).toHaveLength(1);
  });

  it('устаревшая реплика из буфера после обрыва связи не срабатывает', () => {
    const { auto, asked, time } = setup();
    auto.onFinal(question('a', undefined, time() - 120_000));
    expect(asked).toEqual([]);
  });

  it('занято: запрос преподавателя не отменён, пауза не потрачена', () => {
    const { auto, asked, time } = setup({ result: null });
    auto.onFinal(question('a', 'Почему дробь не сокращается?', time()));
    expect(asked).toHaveLength(1);
    auto.onFinal(question('b', 'Как найти общий знаменатель?', time()));
    expect(asked, 'отказ не запускает паузу').toHaveLength(2);
  });

  it('предел на сеанс: цикл из разных вопросов не тратит деньги без конца; новый сеанс сбрасывает', () => {
    const { auto, asked, advance, time } = setup();
    for (let i = 0; i < AUTO_HINT_SESSION_LIMIT + 20; i++) {
      auto.onFinal(question(`q${i}`, `Как решить задачу номер ${i}?`, time()));
      advance(AUTO_HINT_COOLDOWN_MS);
    }
    expect(asked).toHaveLength(AUTO_HINT_SESSION_LIMIT);
    expect(auto.limitReached()).toBe(true);
    auto.reset();
    expect(auto.limitReached()).toBe(false);
    auto.onFinal(question('next', 'Как решить ещё одну задачу?', time()));
    expect(asked).toHaveLength(AUTO_HINT_SESSION_LIMIT + 1);
  });
});
