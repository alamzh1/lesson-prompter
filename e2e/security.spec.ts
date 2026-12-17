import { expect, test } from '@playwright/test';
import { startFakeDeepgram } from './fake-deepgram';
import { freshDataDir, launch, removeDataDir, settled } from './helpers';

test('sandbox, изоляция, CSP и запрет сети работают в настоящем окне', async () => {
  const data = freshDataDir();
  const { app, page } = await launch(data);
  try {
    await settled(app);
    const prefs = await app.evaluate(({ BrowserWindow }) => (BrowserWindow.getAllWindows()[0]?.webContents as unknown as { getLastWebPreferences(): unknown }).getLastWebPreferences());
    expect(prefs).toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true });

    const world = await page.evaluate(() => ({
      apiKeys: Object.keys(window.api).sort(),
      require: typeof (window as unknown as { require?: unknown }).require,
      process: typeof (window as unknown as { process?: unknown }).process,
    }));
    expect(world.apiKeys).toEqual([
      'audioDevices', 'audioState', 'audioTest', 'audioToggle', 'chatgptCancelSignIn', 'chatgptModels', 'chatgptOpenUsage', 'chatgptSignIn', 'chatgptSignOut', 'clearHistory', 'closeSettings', 'deleteApiKey', 'deleteOpenAiKey', 'deleteSttKey', 'exportLesson', 'exportPickDir',
      'focusInput', 'getLastCheck', 'getSettings', 'getWindowState', 'gigaamCancel', 'gigaamInstall', 'gigaamPlan', 'hideWindow', 'interviewCancel', 'interviewCopy', 'interviewGenerate', 'interviewGetState', 'lessonUnsaved', 'notesEdit', 'notesNewText',
      'notesOpenRecent', 'notesPickFile', 'notesRecent', 'notesResolveConflict', 'notesSetEditing', 'notesSetPosition', 'notesState', 'notesToggleMark', 'onAudioLevel',
      'onAudioState', 'onChatgptAuth', 'onCheckResult', 'onGigaamProgress', 'onGigaamResult', 'onHistoryCleared', 'onHotkey', 'onInterviewChunk', 'onInterviewState', 'onNotesState', 'onSessionState', 'onSettings',
      'onSttFinal', 'onSttPartial', 'onSttState', 'onWhisperProgress', 'onWindowState', 'onWizardOpen', 'openSettings', 'openWizard', 'openaiModels', 'permissions', 'releaseFocus',
      'requestMicrophone', 'runCheck', 'saveApiKey', 'saveErrorReport', 'saveHotkeys', 'saveOpenAiKey', 'saveSttKey', 'sessionCollapse', 'sessionCost', 'sessionExpand', 'sessionSetAnswerOpen',
      'sessionSetPreview', 'sessionStart', 'sessionState', 'sessionStop', 'setOpacity', 'setSettings', 'sttState', 'sttTranscript', 'takeStartupNotice', 'whisperInstall', 'whisperPlan',
    ]);
    expect(world.require).toBe('undefined');
    expect(world.process).toBe('undefined');
    expect((await page.evaluate(() => window.api.getWindowState())).opacity).toBe(100);

    const csp = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).not.toContain('unsafe');
    expect(csp).not.toContain('http');

    // CSP не только записан, но и действует: встроенный скрипт не выполняется, сеть закрыта.
    const blocked = await page.evaluate(async () => {
      const script = document.createElement('script');
      script.textContent = 'window.__inline = true';
      document.head.append(script);
      const fetched = await fetch('https://example.com/').then(() => 'ok', () => 'blocked');
      const image = await new Promise((resolve) => {
        const img = new Image();
        img.onload = () => resolve('ok');
        img.onerror = () => resolve('blocked');
        img.src = 'https://example.com/x.png';
      });
      return { inline: (window as unknown as { __inline?: boolean }).__inline ?? false, fetched, image };
    });
    expect(blocked).toEqual({ inline: false, fetched: 'blocked', image: 'blocked' });

    // Запрос из main тоже упирается в блокировку сессии, а не уходит в сеть.
    const mainFetch = await app.evaluate(({ session }) =>
      session.defaultSession.fetch('https://example.com/').then(() => 'ok', () => 'blocked'),
    );
    expect(mainFetch).toBe('blocked');
  } finally {
    await app.close();
    removeDataDir(data);
  }
});

test('окно не может открыть WebSocket: к провайдеру речи ходит только main', async () => {
  const fake = await startFakeDeepgram();
  const data = freshDataDir();
  const { app, page } = await launch(data, { sttBase: fake.url });
  try {
    await settled(app);
    const outcome = await page.evaluate(
      (url) =>
        new Promise<string>((resolve) => {
          try {
            const socket = new WebSocket(`${url}/v1/listen`);
            socket.onopen = () => resolve('open');
            socket.onerror = () => resolve('blocked');
            socket.onclose = () => resolve('blocked');
          } catch {
            resolve('blocked');
          }
        }),
      fake.url,
    );
    expect(outcome).toBe('blocked');
    expect(fake.attempts).toEqual([]);
  } finally {
    await app.close();
    await fake.close();
    removeDataDir(data);
  }
});

test('без LP_E2E тестового шва нет', async () => {
  const data = freshDataDir();
  const { app } = await launch(data, { seam: false });
  try {
    await app.firstWindow();
    await new Promise((r) => setTimeout(r, 500));
    expect(await app.evaluate(() => typeof (globalThis as { __lpTest?: unknown }).__lpTest)).toBe('undefined');
  } finally {
    await app.close();
    removeDataDir(data);
  }
});
