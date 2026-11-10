import { beforeEach, describe, expect, it } from 'vitest';
import { CHECK_CONTROL_COLOR, CHECK_FILL_COLOR } from '../../shared/check-colors';
import { createCheckService, type CheckDeps, type CheckFrame } from './check-service';
import { toFrameRect, type Rgb } from './analyze';

const DISPLAY = { id: 1, bounds: { x: 0, y: 0, width: 100, height: 100 } };
const WINDOW = { x: 50, y: 10, width: 40, height: 40 };
const CONTROL = { x: 5, y: 60, width: 20, height: 20 };

function fakeFrame(paints: { rect: typeof WINDOW; color: Rgb }[], scale = 2, base: Rgb = { r: 0, g: 0, b: 0 }): CheckFrame {
  const w = DISPLAY.bounds.width * scale;
  const h = DISPLAY.bounds.height * scale;
  const bitmap = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let c = base;
      for (const p of paints) {
        const r = toFrameRect(p.rect, DISPLAY.bounds, w, h);
        if (x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height) c = p.color;
      }
      const i = (y * w + x) * 4;
      bitmap[i] = c.b;
      bitmap[i + 1] = c.g;
      bitmap[i + 2] = c.r;
      bitmap[i + 3] = 255;
    }
  }
  return { bitmap, width: w, height: h, order: 'bgra', toPreview: () => 'data:image/jpeg;base64,AAAA' };
}

const frames = {
  windowCaught: () => fakeFrame([{ rect: WINDOW, color: CHECK_FILL_COLOR }, { rect: CONTROL, color: CHECK_CONTROL_COLOR }]),
  windowAbsent: () => fakeFrame([{ rect: CONTROL, color: CHECK_CONTROL_COLOR }]),
  black: () => fakeFrame([]),
};

function setup(overrides: Partial<CheckDeps> = {}, opts: { visible?: boolean; painted?: boolean; controlThrows?: boolean; window?: Partial<CheckDeps['window']> } = {}) {
  const log: string[] = [];
  let visible = opts.visible ?? true;
  const win: CheckDeps['window'] = {
    isVisible: () => visible,
    toggle: () => { visible = !visible; log.push(visible ? 'show' : 'hide'); },
    hide: () => { visible = false; log.push('hide'); },
    setCheckFill: (on) => { log.push(on ? 'fill-on' : 'fill-off'); },
    whenFillPainted: async () => opts.painted ?? true,
    getBounds: () => WINDOW,
    getDisplay: () => DISPLAY,
    showControlWindow: async () => {
      log.push('control-show');
      if (opts.controlThrows) throw new Error('нет окна');
      return CONTROL;
    },
    hideControlWindow: () => { log.push('control-hide'); },
    ...opts.window,
  };
  const results: string[] = [];
  const service = createCheckService({
    window: win,
    platform: 'darwin',
    release: '25.6.0',
    permission: () => 'granted',
    capture: async () => frames.windowAbsent(),
    onResult: (r) => results.push(r.status),
    settleMs: 0,
    checkTimeoutMs: 50,
    ...overrides,
  });
  return { service, log, results, isVisible: () => visible };
}

const restored = (log: string[]) => {
  expect(log).toContain('fill-off');
  expect(log).toContain('control-hide');
};

describe('вердикт', () => {
  it('окно поймано → visible, reason captured, есть кадр и рамка в долях', async () => {
    const { service } = setup({ capture: async () => frames.windowCaught() });
    const r = await service.run();
    expect(r).toMatchObject({ status: 'visible', reason: 'captured', caveatSck: true });
    expect(r.capturedShare).toBe(1);
    expect(r.windowRect).toEqual({ x: 0.5, y: 0.1, width: 0.4, height: 0.4 });
    expect(r.framePreview).toMatch(/^data:image\/jpeg;base64,/);
  });

  it('окна нет, контрольное есть → protected, reason ok', async () => {
    const r = await setup().service.run();
    expect(r).toMatchObject({ status: 'protected', reason: 'ok', capturedShare: 0 });
  });

  it('чёрный кадр → unverified control-missing, никогда не зелёный', async () => {
    const r = await setup({ capture: async () => frames.black() }).service.run();
    expect(r).toMatchObject({ status: 'unverified', reason: 'control-missing' });
  });

  it('кадр нулевого размера → unverified capture-failed', async () => {
    const empty: CheckFrame = { bitmap: new Uint8Array(0), width: 0, height: 0, order: 'bgra', toPreview: () => '' };
    const r = await setup({ capture: async () => empty }).service.run();
    expect(r).toMatchObject({ status: 'unverified', reason: 'capture-failed' });
  });

  it('заливка не успела отрисоваться → не зелёный: кадр без заливки ничего не доказывает', async () => {
    const { service, log } = setup({}, { painted: false });
    const r = await service.run();
    expect(r).toMatchObject({ status: 'unverified', reason: 'capture-failed' });
    restored(log);
  });

  it('окно целиком вне кадра → не зелёный: искать заливку было негде', async () => {
    const offscreen = { ...stubWindow([]), getBounds: () => ({ x: 5000, y: 5000, width: 40, height: 40 }) };
    const service = createCheckService({
      window: offscreen,
      platform: 'darwin',
      release: '25.6.0',
      permission: () => 'granted',
      capture: async () => frames.windowAbsent(),
      settleMs: 0,
    });
    expect((await service.run()).status).toBe('unverified');
  });

  it('нет разрешения → unverified no-permission, окно не трогаем, захвата нет', async () => {
    let captured = false;
    const { service, log } = setup({ permission: () => 'denied', capture: async () => { captured = true; return frames.windowCaught(); } });
    const r = await service.run();
    expect(r).toMatchObject({ status: 'unverified', reason: 'no-permission' });
    expect(captured).toBe(false);
    expect(log).toEqual([]);
  });

  it('старая ОС → unsupported os-too-old для обеих платформ, без захвата', async () => {
    for (const [platform, release] of [['darwin', '21.6.0'], ['win32', '10.0.18363']] as const) {
      const { service, log } = setup({ platform, release });
      expect(await service.run()).toMatchObject({ status: 'unsupported', reason: 'os-too-old' });
      expect(log).toEqual([]);
    }
  });

  it('Windows новее 2004: оговорки про ScreenCaptureKit нет, разрешение не спрашивается', async () => {
    const r = await setup({ platform: 'win32', release: '10.0.22631', permission: () => 'denied' }).service.run();
    expect(r).toMatchObject({ status: 'protected', caveatSck: false });
  });
});

describe('возврат окна', () => {
  it('захват бросил ошибку → заливка и контрольное окно сняты, вердикт жёлтый', async () => {
    const { service, log } = setup({ capture: async () => { throw new Error('сбой захвата'); } });
    const r = await service.run();
    expect(r).toMatchObject({ status: 'unverified', reason: 'capture-failed' });
    restored(log);
  });

  it('контрольное окно не создалось → всё равно всё снято', async () => {
    const { service, log } = setup({}, { controlThrows: true });
    expect((await service.run()).status).toBe('unverified');
    restored(log);
  });

  it('захват завис → таймаут, всё снято', async () => {
    const { service, log } = setup({ capture: () => new Promise(() => undefined) });
    expect(await service.run()).toMatchObject({ status: 'unverified', reason: 'capture-failed' });
    restored(log);
  });

  it('снятие заливки упало → контрольное окно всё равно закрыто', async () => {
    const log: string[] = [];
    const service = createCheckService({
      window: { ...stubWindow(log), setCheckFill: (on) => { if (!on) throw new Error('нет окна'); } },
      platform: 'darwin',
      release: '25.6.0',
      permission: () => 'granted',
      capture: async () => frames.windowAbsent(),
      settleMs: 0,
    });
    await service.run();
    expect(log).toContain('control-hide');
  });

  it('скрытое окно показывается на время проверки и снова скрывается', async () => {
    const { service, log, isVisible } = setup({}, { visible: false });
    await service.run();
    expect(log[0]).toBe('show');
    expect(log.at(-1)).toBe('hide');
    expect(isVisible()).toBe(false);
  });

  it('скрытое окно скрывается и при ошибке', async () => {
    const { service, isVisible } = setup({ capture: async () => { throw new Error('x'); } }, { visible: false });
    await service.run();
    expect(isVisible()).toBe(false);
  });

  it('видимое окно остаётся видимым', async () => {
    const { service, isVisible } = setup();
    await service.run();
    expect(isVisible()).toBe(true);
  });

  it('заливка включена раньше захвата, контрольное окно показано раньше захвата', async () => {
    let atCapture: string[] = [];
    const ctx = setup({ capture: async () => { atCapture = [...ctx.log]; return frames.windowAbsent(); } });
    await ctx.service.run();
    expect(atCapture).toEqual(['fill-on', 'control-show']);
  });
});

describe('окно изменилось, пока шёл захват', () => {
  /** Подставной захват: перед возвратом кадра, на котором заливки нет, с окном что-то происходит. */
  function changedDuringCapture(change: { hide?: boolean; bounds?: typeof WINDOW; displayId?: number; workAreaY?: number }) {
    let visible = true;
    let bounds = WINDOW;
    let display: typeof DISPLAY & { workArea?: typeof WINDOW } = change.workAreaY === undefined ? DISPLAY : { ...DISPLAY, workArea: { x: 0, y: change.workAreaY, width: 100, height: 90 } };
    const ctx = setup(
      {
        capture: async () => {
          if (change.hide) visible = false;
          if (change.bounds) bounds = change.bounds;
          if (change.displayId !== undefined) display = { ...DISPLAY, id: change.displayId };
          return frames.windowAbsent();
        },
      },
      { window: { isVisible: () => visible, getBounds: () => bounds, getDisplay: () => display } },
    );
    return { ...ctx, isVisibleNow: () => visible };
  }

  it('окно скрыли в момент захвата → не зелёный, окно остаётся скрытым', async () => {
    const { service, log, isVisibleNow } = changedDuringCapture({ hide: true });
    const r = await service.run();
    expect(r).toMatchObject({ status: 'unverified', reason: 'capture-failed' });
    expect(r.framePreview).toBeUndefined();
    expect(isVisibleNow()).toBe(false);
    restored(log);
  });

  it('окно сдвинули в момент захвата → не зелёный', async () => {
    const { service, log } = changedDuringCapture({ bounds: { ...WINDOW, x: WINDOW.x - 30 } });
    expect(await service.run()).toMatchObject({ status: 'unverified', reason: 'capture-failed' });
    restored(log);
  });

  it('окно ушло на другой дисплей в момент захвата → не зелёный', async () => {
    const { service } = changedDuringCapture({ displayId: 2 });
    expect(await service.run()).toMatchObject({ status: 'unverified', reason: 'capture-failed' });
  });

  it('рост на 32 px вверх, как у первого захвата на macOS 26, вердикт не портит', async () => {
    const { service } = changedDuringCapture({ bounds: { ...WINDOW, y: WINDOW.y - 32, height: WINDOW.height + 32 } });
    expect(await service.run()).toMatchObject({ status: 'protected', reason: 'ok' });
  });

  it('окно у верхнего края: рост упирается в рабочую область и уходит вниз, вердикт не портит', async () => {
    // Снято с настоящего окна: y 41 → 33 при рабочей области от 33, высота 240 → 272.
    const { service } = changedDuringCapture({ workAreaY: 2, bounds: { ...WINDOW, y: 2, height: WINDOW.height + 32 } });
    expect(await service.run()).toMatchObject({ status: 'protected', reason: 'ok' });
  });

  it('у верхнего края тоже не больше 32 px и прежняя область внутри окна', async () => {
    const taller = changedDuringCapture({ workAreaY: 2, bounds: { ...WINDOW, y: 2, height: WINDOW.height + 33 } });
    expect((await taller.service.run()).status).toBe('unverified');
    const moved = changedDuringCapture({ workAreaY: 2, bounds: { ...WINDOW, y: 2 } });
    expect((await moved.service.run()).status).toBe('unverified');
  });

  it.each([
    ['на 33 px вверх', { ...WINDOW, y: WINDOW.y - 33, height: WINDOW.height + 33 }],
    ['на 32 px вниз', { ...WINDOW, height: WINDOW.height + 32 }],
    ['сдвиг вверх без роста', { ...WINDOW, y: WINDOW.y - 32 }],
    ['сжатие снизу', { ...WINDOW, y: WINDOW.y + 32, height: WINDOW.height - 32 }],
  ])('другое изменение размера (%s) → не зелёный', async (_name, bounds) => {
    const { service } = changedDuringCapture({ bounds });
    expect((await service.run()).status).toBe('unverified');
  });
});

describe('общий предел времени и исключения на любом шаге', () => {
  const never = <T,>() => new Promise<T>(() => undefined);
  const after = <T,>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
  const FAIL_FAST = { timeout: 1000 };

  it('зависла проверка заливки → жёлтый, всё снято, новая проверка запускается', FAIL_FAST, async () => {
    let hang = true;
    let captures = 0;
    const { service, log, results } = setup(
      { capture: async () => { captures++; return frames.windowAbsent(); } },
      { window: { whenFillPainted: () => (hang ? never<boolean>() : Promise.resolve(true)) } },
    );
    expect(await service.run()).toMatchObject({ status: 'unverified', reason: 'capture-failed' });
    restored(log);
    expect(captures).toBe(0);
    expect(results).toEqual(['checking', 'unverified']);
    hang = false;
    expect((await service.run()).status).toBe('protected');
    expect(captures).toBe(1);
  });

  it('зависло контрольное окно → жёлтый, всё снято, новая проверка запускается', FAIL_FAST, async () => {
    let hang = true;
    const { service, log } = setup({}, { window: { showControlWindow: () => (hang ? never<typeof CONTROL>() : Promise.resolve(CONTROL)) } });
    expect(await service.run()).toMatchObject({ status: 'unverified', reason: 'capture-failed' });
    restored(log);
    hang = false;
    expect((await service.run()).status).toBe('protected');
  });

  it('второй вызов во время зависания получает ту же проверку, а не запускает новую', FAIL_FAST, async () => {
    let fills = 0;
    const { service } = setup({}, { window: { whenFillPainted: () => { fills++; return never<boolean>(); } } });
    const [a, b] = await Promise.all([service.run(), service.run()]);
    expect(a).toBe(b);
    expect(fills).toBe(1);
  });

  it('предел общий на все шаги: каждый шаг короче предела, вместе длиннее → жёлтый', FAIL_FAST, async () => {
    const { service, log } = setup(
      { capture: () => after(30, frames.windowAbsent()) },
      { window: { whenFillPainted: () => after(30, true), showControlWindow: () => after(30, CONTROL) } },
    );
    expect(await service.run()).toMatchObject({ status: 'unverified', reason: 'capture-failed' });
    restored(log);
  });

  it('шаг, ответивший после предела, не продолжает проверку за уже возвращённым окном', FAIL_FAST, async () => {
    let captured = false;
    const { service, log } = setup(
      { capture: async () => { captured = true; return frames.windowAbsent(); } },
      { window: { whenFillPainted: () => after(80, true) } },
    );
    expect((await service.run()).status).toBe('unverified');
    await after(60, null);
    expect(log).not.toContain('control-show');
    expect(captured).toBe(false);
  });

  it('permission() бросил → жёлтый, индикатор не остаётся серым, новая проверка запускается', FAIL_FAST, async () => {
    let broken = true;
    const { service, results } = setup({ permission: () => { if (broken) throw new Error('сбой'); return 'granted'; } });
    expect(await service.run()).toMatchObject({ status: 'unverified', reason: 'capture-failed' });
    expect(results).toEqual(['checking', 'unverified']);
    broken = false;
    expect((await service.run()).status).toBe('protected');
  });

  it('isVisible() бросил до проверки → жёлтый, индикатор не остаётся серым', FAIL_FAST, async () => {
    const { service, results } = setup({}, { window: { isVisible: () => { throw new Error('нет окна'); } } });
    expect(await service.run()).toMatchObject({ status: 'unverified', reason: 'capture-failed' });
    expect(results).toEqual(['checking', 'unverified']);
  });

  it('isVisible() бросил после кадра → жёлтый, всё снято', FAIL_FAST, async () => {
    let afterCapture = false;
    const { service, log } = setup(
      { capture: async () => { afterCapture = true; return frames.windowAbsent(); } },
      { window: { isVisible: () => { if (afterCapture) throw new Error('нет окна'); return true; } } },
    );
    expect(await service.run()).toMatchObject({ status: 'unverified', reason: 'capture-failed' });
    restored(log);
  });

  it('getBounds() бросил после кадра → жёлтый, всё снято', FAIL_FAST, async () => {
    let afterCapture = false;
    const { service, log } = setup(
      { capture: async () => { afterCapture = true; return frames.windowAbsent(); } },
      { window: { getBounds: () => { if (afterCapture) throw new Error('нет окна'); return WINDOW; } } },
    );
    expect(await service.run()).toMatchObject({ status: 'unverified', reason: 'capture-failed' });
    restored(log);
  });

  it('подписчик бросил → run всё равно отдаёт итог, новая проверка запускается', FAIL_FAST, async () => {
    const { service } = setup({ onResult: () => { throw new Error('окна уже нет'); } });
    expect((await service.run()).status).toBe('protected');
    expect(service.last()?.status).toBe('protected');
    expect((await service.run()).status).toBe('protected');
  });
});

describe('параллельные вызовы и память', () => {
  let calls = 0;
  beforeEach(() => { calls = 0; });

  it('второй вызов получает результат идущей проверки', async () => {
    const { service } = setup({ capture: async () => { calls++; return frames.windowAbsent(); } });
    const [a, b] = await Promise.all([service.run(), service.run()]);
    expect(calls).toBe(1);
    expect(a).toBe(b);
  });

  it('после завершения можно запустить новую проверку', async () => {
    const { service } = setup({ capture: async () => { calls++; return frames.windowAbsent(); } });
    await service.run();
    await service.run();
    expect(calls).toBe(2);
  });

  it('last хранит последний итог; подписчик видит checking и итог', async () => {
    const { service, results } = setup();
    expect(service.last()).toBeNull();
    const r = await service.run();
    expect(service.last()).toBe(r);
    expect(results).toEqual(['checking', 'protected']);
  });
});

function stubWindow(log: string[]): CheckDeps['window'] {
  return {
    isVisible: () => true,
    toggle: () => undefined,
    hide: () => undefined,
    setCheckFill: () => undefined,
    whenFillPainted: async () => true,
    getBounds: () => WINDOW,
    getDisplay: () => DISPLAY,
    showControlWindow: async () => CONTROL,
    hideControlWindow: () => { log.push('control-hide'); },
  };
}
