import { describe, expect, it } from 'vitest';
import { loadRunEnabled, seamEnabled } from './seam-flag';

describe('когда включается тестовый шов', () => {
  it('в разработке и в тестах — только по LP_E2E=1', () => {
    expect(seamEnabled({ LP_E2E: '1' }, false)).toBe(true);
    expect(seamEnabled({}, false)).toBe(false);
    expect(seamEnabled({ LP_E2E: '0' }, false)).toBe(false);
    expect(seamEnabled({ LP_E2E: 'true' }, false)).toBe(false);
  });

  it('в упакованном приложении — никогда, что бы ни стояло в окружении', () => {
    expect(seamEnabled({ LP_E2E: '1' }, true)).toBe(false);
    expect(seamEnabled({ LP_E2E: '1', LP_API_BASE: 'http://127.0.0.1:1', LP_STT_BASE: 'x' }, true)).toBe(false);
  });
});

describe('когда включается нагрузочный режим', () => {
  it('только вместе со швом и по LP_LOAD=1', () => {
    expect(loadRunEnabled({ LP_E2E: '1', LP_LOAD: '1' }, false)).toBe(true);
    expect(loadRunEnabled({ LP_LOAD: '1' }, false)).toBe(false);
    expect(loadRunEnabled({ LP_E2E: '1' }, false)).toBe(false);
    expect(loadRunEnabled({ LP_E2E: '1', LP_LOAD: 'true' }, false)).toBe(false);
  });

  it('в упакованном приложении — никогда', () => {
    expect(loadRunEnabled({ LP_E2E: '1', LP_LOAD: '1' }, true)).toBe(false);
  });
});
