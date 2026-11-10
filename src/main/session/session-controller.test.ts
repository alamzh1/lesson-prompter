import { describe, expect, it } from 'vitest';
import { createSessionController, type SessionDeps } from './session-controller';

function setup(overrides: Partial<SessionDeps> = {}) {
  const log: string[] = [];
  let visible = true;
  const controller = createSessionController({
    windows: {
      setCompact: (on) => log.push(`compact:${on}`),
      setCompactPanel: (panel) => log.push(`panel:${panel}`),
      isVisible: () => visible,
    },
    startListening: async () => {
      log.push('listen:on');
    },
    stopListening: async () => {
      log.push('listen:off');
    },
    clearLesson: () => log.push('clear'),
    setEscape: (on) => log.push(`esc:${on}`),
    onChange: () => undefined,
    ...overrides,
  });
  return { controller, log, setVisible: (v: boolean) => (visible = v) };
}

describe('сеанс', () => {
  it('старт: новый урок, полоска, прослушивание', async () => {
    const { controller, log } = setup();
    await controller.start();
    expect(log).toEqual(['clear', 'compact:true', 'panel:bar', 'listen:on']);
    expect(controller.state()).toMatchObject({ active: true, compact: true, answerOpen: false });
  });

  it('нет разрешения или ключа: прослушивание упало, сеанс всё равно открыт', async () => {
    const { controller } = setup({
      startListening: async () => {
        throw new Error('нет доступа');
      },
    });
    await expect(controller.start()).resolves.toBeUndefined();
    expect(controller.state()).toMatchObject({ active: true, compact: true });
  });

  it('повторный старт во время сеанса не очищает урок: только сворачивает', async () => {
    const { controller, log } = setup();
    await controller.start();
    controller.expand();
    log.length = 0;
    await controller.start();
    expect(log).toEqual(['compact:true', 'panel:bar']);
    expect(controller.state().active).toBe(true);
  });

  it('завершение: окно возвращается, прослушивание останавливается, урок не очищается', async () => {
    const { controller, log } = setup();
    await controller.start();
    log.length = 0;
    await controller.stop();
    expect(log).toContain('compact:false');
    expect(log).toContain('listen:off');
    expect(log).not.toContain('clear');
    expect(controller.state()).toMatchObject({ active: false, compact: false });
  });

  it('прослушивание не останавливается — окно всё равно возвращается', async () => {
    const { controller, log } = setup({
      stopListening: async () => {
        throw new Error('сбой');
      },
    });
    await controller.start();
    await expect(controller.stop()).resolves.toBeUndefined();
    expect(log).toContain('compact:false');
  });

  it('высота полоски: ответ > короткий показ > одна строка', async () => {
    const { controller, log } = setup();
    await controller.start();
    log.length = 0;
    controller.setPreview(true);
    expect(log).toEqual(['panel:preview']);
    controller.answerStarted();
    expect(log.at(-1)).toBe('esc:true');
    expect(log).toContain('panel:answer');
    log.length = 0;
    controller.setAnswerOpen(false);
    expect(log).toEqual(['panel:preview', 'esc:false']);
  });

  it('глобальный Esc занят только пока виден раскрытый ответ в полоске', async () => {
    const { controller, log, setVisible } = setup();
    await controller.start();
    expect(log).not.toContain('esc:true');
    controller.answerStarted();
    expect(log).toContain('esc:true');
    log.length = 0;
    setVisible(false);
    controller.syncEscape();
    expect(log).toEqual(['esc:false']);
    setVisible(true);
    controller.syncEscape();
    controller.expand();
    expect(log.at(-1)).toBe('esc:false');
  });

  it('ответ вне полоски не меняет геометрию', () => {
    const { controller, log } = setup();
    controller.answerStarted();
    expect(log).toEqual([]);
  });
});
