import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CONSOLE_PHRASES, createJournal, describeError, formatConsoleArgs, sanitizeLogText } from './journal';

const HOME = '/Users/ivanova';
const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'lp-journal-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('очистка строки журнала', () => {
  it('ключ Anthropic, OpenAI и Deepgram не проходят ни в каком виде', () => {
    const anthropic = 'sk-ant-api03-AbCdEf0123456789_xyzXYZ-0123456789abcdef';
    const openai = 'sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX0123456789';
    const deepgram = '0123456789abcdef0123456789abcdef01234567';
    const out = sanitizeLogText(`ключ ${anthropic}, ещё ${openai} и deepgram=${deepgram}`, HOME);
    expect(out).not.toContain(anthropic);
    expect(out).not.toContain('AbCdEf0123456789');
    expect(out).not.toContain(openai);
    expect(out).not.toContain(deepgram);
    expect(out).toContain('ключ');
  });

  it('заголовки авторизации: Authorization, Token, Bearer, x-api-key', () => {
    const cases = [
      'Authorization: Token 0123456789abcdef0123456789abcdef01234567',
      'authorization: Bearer abc.def.ghi',
      'headers {"Authorization":"Token secret-value-1"}',
      'x-api-key: secret-value-2',
      'Bearer secret-value-3',
    ];
    for (const line of cases) {
      const out = sanitizeLogText(line, HOME);
      expect(out, line).not.toMatch(/0123456789abcdef0123|abc\.def\.ghi|secret-value/);
    }
  });

  it('вход ChatGPT: JWT, коды и verifier OAuth в адресе и в форме не проходят', () => {
    // Подставные значения той же формы, что у настоящих: короткие сегменты JWT меньше 40 знаков тоже ловятся.
    const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1In0.c2lnbmF0dXJlLWZha2U';
    const lines = [
      `токен ${jwt}`,
      'http://127.0.0.1:1455/auth/callback?code=ac_fakeCode123&state=st_fake456&client_id=oaiapp_fake',
      'grant_type=authorization_code&code=ac_fakeCode123&code_verifier=ver_fake789&redirect_uri=x',
      'grant_type=refresh_token&refresh_token=rt_fake000&client_id=oaiapp_fake',
      'token=rt_fake000&token_type_hint=refresh_token',
      'authorize?id_token_hint=idt_fake111&nonce=nonce_fake222&code_challenge=ch_fake333',
      '{"access_token":"at_fake444","id_token":"idt_fake555"}',
    ];
    for (const line of lines) {
      const out = sanitizeLogText(line, HOME);
      expect(out, line).not.toMatch(/eyJ|fakeCode|st_fake|ver_fake|rt_fake|idt_fake|nonce_fake|ch_fake|at_fake/);
    }
    expect(sanitizeLogText('chatgpt token-http-400', HOME)).toBe('chatgpt token-http-400');
  });

  it('ключ в адресе: ?key=, &token=', () => {
    const out = sanitizeLogText('GET https://api.example.com/v1/listen?model=nova&token=abc123secret&key=def456', HOME);
    expect(out).not.toContain('abc123secret');
    expect(out).not.toContain('def456');
    expect(out).toContain('model=nova');
  });

  it('домашняя папка становится ~, и чужая /Users/<имя> тоже; Windows-пути так же', () => {
    expect(sanitizeLogText(`не открылся ${HOME}/Documents/урок.md`, HOME)).toBe('не открылся ~/Documents/урок.md');
    expect(sanitizeLogText('файл /Users/petrov/notes.md', HOME)).toBe('файл ~/notes.md');
    expect(sanitizeLogText('файл C:\\Users\\Petrov\\notes.md', 'C:\\Users\\Petrov')).toBe('файл ~\\notes.md');
    expect(sanitizeLogText('файл c:\\users\\sidorov\\a.md', HOME)).toBe('файл ~\\a.md');
    expect(sanitizeLogText('/home/kim/.config/x', '/home/kim')).toBe('~/.config/x');
  });

  it('одна строка: переводы строк и табуляции не ломают формат, длина ограничена', () => {
    const out = sanitizeLogText(`первая\nвторая\tтретья${'x'.repeat(1000)}`, HOME);
    expect(out).not.toMatch(/[\n\r\t]/);
    expect(out.length).toBeLessThanOrEqual(300);
  });

  it('ошибка описывается только именем, кодом и syscall: ни сообщения, ни пути (fs.watch по папке с именем ученика, /Volumes)', () => {
    const watch = Object.assign(new Error("ENOENT: no such file or directory, watch '/Users/x/Documents/Петя Иванов'"), { code: 'ENOENT', syscall: 'watch', path: '/Users/x/Documents/Петя Иванов' });
    const volume = Object.assign(new Error("EACCES: permission denied, open '/Volumes/Флешка/Уроки/Иванов.md'"), { code: 'EACCES', syscall: 'open' });
    expect(describeError(watch)).toEqual({ code: 'ENOENT', message: 'Error watch' });
    expect(describeError(volume)).toEqual({ code: 'EACCES', message: 'Error open' });
    const line = formatConsoleArgs(['Слежение за файлом конспекта не запустилось', watch]);
    expect(line).toBe('Слежение за файлом конспекта не запустилось Error[ENOENT](watch)');
    expect(formatConsoleArgs(['Запасная копия конспекта не прочитана', volume])).not.toMatch(/Volumes|Флешка|Иванов/);
  });

  it('испорченный JSON: V8 вставляет в сообщение кусок текста, в журнал идёт только имя', () => {
    let error: unknown;
    try {
      JSON.parse('{"text":"Петя Иванов не понял дроби');
    } catch (caught) {
      error = caught;
    }
    expect(describeError(error)).toEqual({ code: 'SyntaxError', message: 'SyntaxError' });
    expect(formatConsoleArgs(['Запасная копия конспекта не прочитана', error])).toBe('Запасная копия конспекта не прочитана SyntaxError');
  });

  it('строки console пишутся только из белого списка своих фраз; остальное — пометка без текста', () => {
    expect(formatConsoleArgs(['Петя Иванов спросил про дроби'])).toBe('[text]');
    expect(formatConsoleArgs(['Модуль системного звука не загрузился', 'дополнительно /Users/x/a', 3])).toBe('Модуль системного звука не загрузился [text] 3');
    expect(describeError('строка с текстом урока')).toEqual({ code: 'string', message: '' });
    expect(describeError(42)).toEqual({ code: 'number', message: '' });
  });

  it('модуль и код в строке журнала остаются: журнал полезен без сообщений', async () => {
    const dir = tempDir();
    const journal = createJournal({ dir, home: HOME, now: () => 0 });
    const { code, message } = describeError(Object.assign(new Error("ENOENT: watch '/Users/x/Петя'"), { code: 'ENOENT', syscall: 'watch' }));
    journal.log('error', 'process', 'uncaught-exception', `${code} ${message}`);
    await journal.flush();
    expect(readFileSync(join(dir, 'lesson-prompter.log'), 'utf8')).toBe('1970-01-01T00:00:00.000Z\terror\tprocess\tuncaught-exception\tENOENT Error watch\n');
  });
});

describe('журнал на диске', () => {
  it('строка: время, уровень, модуль, код, сообщение; ключ и дом в файл не попадают', async () => {
    const dir = tempDir();
    const journal = createJournal({ dir, home: HOME, now: () => Date.UTC(2026, 10, 5, 10, 0, 0) });
    journal.log('warn', 'anthropic', 'http-401', `ключ sk-ant-api03-SECRETSECRETSECRET в ${HOME}/x`);
    await journal.flush();
    const text = readFileSync(join(dir, 'lesson-prompter.log'), 'utf8');
    expect(text).toBe('2026-11-05T10:00:00.000Z\twarn\tanthropic\thttp-401\tключ sk-ant-*** в ~/x\n');
  });

  it('запись не синхронная: до flush на диске пусто, main не ждёт диска', () => {
    const dir = tempDir();
    const journal = createJournal({ dir, home: HOME });
    journal.log('error', 'main', 'x');
    expect(readdirSync(dir)).toEqual([]);
  });

  it('ротация: не больше трёх файлов по пределу, свежие строки остаются', async () => {
    const dir = tempDir();
    const journal = createJournal({ dir, home: HOME, maxBytes: 2000, files: 3 });
    for (let i = 0; i < 200; i++) {
      journal.log('error', 'main', `c${i}`, 'x'.repeat(50));
      if (i % 10 === 0) await journal.flush();
    }
    await journal.flush();
    const names = readdirSync(dir).sort();
    expect(names).toEqual(['lesson-prompter.1.log', 'lesson-prompter.2.log', 'lesson-prompter.log']);
    for (const name of names) expect(statSync(join(dir, name)).size).toBeLessThanOrEqual(2000);
    expect(readFileSync(join(dir, 'lesson-prompter.log'), 'utf8')).toContain('\tc199\t');
    const all = await journal.read();
    expect(all.indexOf('\tc150\t')).toBeLessThan(all.indexOf('\tc199\t'));
  });

  it('одинаковые строки подряд схлопываются в счётчик: цикл ошибок не вытесняет историю', async () => {
    const dir = tempDir();
    const journal = createJournal({ dir, home: HOME });
    for (let i = 0; i < 500; i++) journal.log('error', 'vad', 'frame-failed');
    journal.log('warn', 'stt', 'network');
    await journal.flush();
    const lines = readFileSync(join(dir, 'lesson-prompter.log'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toMatch(/повторилось 499/);
  });

  it('сбой диска не роняет приложение и не растит память без предела', async () => {
    let calls = 0;
    const journal = createJournal({
      dir: '/nonexistent',
      home: HOME,
      fs: {
        mkdir: () => Promise.resolve(),
        appendFile: () => {
          calls++;
          return Promise.reject(Object.assign(new Error('no space'), { code: 'ENOSPC' }));
        },
        stat: () => Promise.reject(new Error('nope')),
        rename: () => Promise.resolve(),
        rm: () => Promise.resolve(),
        readFile: () => Promise.reject(new Error('nope')),
      },
    });
    for (let i = 0; i < 5000; i++) journal.log('error', 'main', `c${i}`);
    await expect(journal.flush()).resolves.toBeUndefined();
    await expect(journal.flush()).resolves.toBeUndefined();
    expect(journal.pending()).toBeLessThanOrEqual(1000);
    expect(calls).toBeGreaterThan(0);
    expect(() => journal.flushSync()).not.toThrow();
  });
});

describe('белый список фраз', () => {
  it('каждая фраза console.error/warn в main есть в списке: иначе в журнале она станет [text]', () => {
    const root = dirname(fileURLToPath(import.meta.url));
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [join(dir, e.name)] : []));
    const phrases = walk(root).flatMap((file) => [...readFileSync(file, 'utf8').matchAll(/console\.(?:error|warn)\(\s*(['"`])([^'"`]*)\1/g)].map((m) => m[2] as string));
    expect(phrases.length).toBeGreaterThan(10);
    expect(phrases.filter((p) => !CONSOLE_PHRASES.has(p))).toEqual([]);
  });
});
