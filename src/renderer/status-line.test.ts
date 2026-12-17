import { afterEach, describe, expect, it } from 'vitest';
import type { AudioPhase } from '../shared/audio';
import type { InterviewAnswer } from '../shared/ipc';
import { listenTip, speechNotice, statusText, soundTestNotice, transcriptEmptyText, vocabularyNote } from './status-line';
import { setLanguage, strings } from './strings';

type Answer = Pick<InterviewAnswer, 'status' | 'text' | 'error'>;
const answer = (status: Answer['status'], text = 'Фраза', error?: Answer['error']): Answer => ({ status, text, ...(error ? { error } : {}) });
const base = (phase: AudioPhase | null, a: Answer | null = null) => ({ answer: a, clickThroughText: null, toast: null, phase });

afterEach(() => setLanguage('ru'));

describe('строка статуса', () => {
  it('идёт прослушивание — «Слушаю…» на русском и английском', () => {
    expect(statusText(base('listening'))).toBe('Слушаю…');
    setLanguage('en');
    expect(statusText(base('listening'))).toBe('Listening…');
  });

  it('обрыв связи — переподключение, а не «Готово»; вернулась связь — снова «Слушаю…»', () => {
    const done = answer('done');
    expect(statusText(base('reconnecting', done))).toBe('Переподключение…');
    expect(statusText(base('listening', done))).toBe('Слушаю…');
  });

  it('«Думаю…», «Отвечаю…» и ошибка сети главнее «Слушаю…»', () => {
    expect(statusText(base('listening', answer('streaming', '')))).toBe(strings.chat.thinking);
    expect(statusText(base('listening', answer('streaming')))).toBe(strings.chat.streaming);
    expect(statusText(base('listening', answer('error', '', 'network')))).toBe(strings.errors.network);
  });

  it('текст ошибки называет выбранный источник: OpenAI, а не Anthropic', () => {
    expect(statusText({ ...base(null, answer('error', '', 'network')), source: 'openai' })).toBe('Нет связи с OpenAI. Проверьте интернет и нажмите «Повторить».');
    expect(statusText({ ...base(null, answer('error', '', 'refused')), source: 'chatgpt' })).toBe('ChatGPT отказался отвечать на этот вопрос. Попробуйте сформулировать иначе.');
    expect(statusText({ ...base(null, answer('error', '', 'signed-out')), source: 'chatgpt' })).toBe('Вход в ChatGPT истёк — войдите снова: настройки, раздел «Ответы».');
  });

  it('после конца прослушивания «Слушаю…» не остаётся', () => {
    expect(statusText(base('off', answer('done')))).toBe(strings.chat.ready);
    expect(statusText(base('off', answer('cancelled')))).toBe(strings.chat.cancelled);
    expect(statusText(base('off'))).toBe('');
    expect(statusText(base(null))).toBe('');
    expect(statusText(base('error'))).toBe('');
  });

  it('сквозные клики и тост главнее всего', () => {
    expect(statusText({ ...base('listening'), toast: 'Привет' })).toBe('Привет');
    expect(statusText({ ...base('listening'), clickThroughText: 'Сквозные' })).toBe('Сквозные');
  });
});

describe('предупреждение у проверки звука', () => {
  it('для облачного провайдера говорит, что фрагмент уйдёт в сервис распознавания', () => {
    for (const p of ['deepgram', 'openai'] as const) {
      expect(soundTestNotice(p)).toMatch(/уйдёт.*распознаван/);
    }
    setLanguage('en');
    expect(soundTestNotice('deepgram')).toMatch(/sent to the cloud speech/i);
  });

  it('для локального whisper текста нет', () => {
    expect(soundTestNotice('whisper')).toBeNull();
  });
});

describe('тексты по выбранному движку', () => {
  const CLOUD = /обла|cloud/i;

  it.each(['gigaam', 'whisper'] as const)('%s: ни напоминание, ни проверка звука, ни подсказка кнопки не говорят про передачу в облако', (provider) => {
    for (const language of ['ru', 'en'] as const) {
      setLanguage(language);
      expect(speechNotice(provider)).not.toMatch(CLOUD);
      expect(speechNotice(provider)).not.toMatch(/deepgram|openai/i);
      expect(listenTip(provider)).not.toMatch(CLOUD);
      expect(soundTestNotice(provider)).toBeNull();
    }
  });

  it.each(['deepgram', 'openai'] as const)('%s: предупреждение про облако остаётся и называет провайдера', (provider) => {
    expect(speechNotice(provider)).toMatch(/облачн/);
    expect(speechNotice(provider)).toContain(provider === 'deepgram' ? 'Deepgram' : 'OpenAI');
    expect(listenTip(provider)).toContain(provider === 'deepgram' ? 'Deepgram' : 'OpenAI');
    setLanguage('en');
    expect(speechNotice(provider)).toMatch(/cloud/);
  });

  it('пустая лента не обещает текст во время речи там, где нет потока', () => {
    for (const provider of ['gigaam', 'openai', 'whisper'] as const) expect(transcriptEmptyText(provider)).toMatch(/после паузы/);
    expect(transcriptEmptyText('deepgram')).not.toMatch(/после паузы/);
    setLanguage('en');
    expect(transcriptEmptyText('gigaam')).toMatch(/after a pause/);
  });

  it('переподключение локального движка не называется переподключением к сервису', () => {
    expect(statusText({ ...base('reconnecting'), provider: 'gigaam' })).toBe(strings.stt.engineRestarting);
    expect(statusText({ ...base('reconnecting'), provider: 'deepgram' })).toBe('Переподключение…');
  });

  it('примечание к словарю называет, что делает выбранный движок', () => {
    expect(vocabularyNote('gigaam', [])).toMatch(/GigaAM/);
    expect(vocabularyNote('gigaam', ['Python'])).toContain('Python');
    setLanguage('en');
    expect(vocabularyNote('gigaam', ['Python'])).toMatch(/not applied/);
  });
});
