import { Menu, nativeImage, Tray } from 'electron';
import { strings } from '../renderer/strings';
import { TRAY_COLOR_1X, TRAY_COLOR_2X, TRAY_TEMPLATE_1X, TRAY_TEMPLATE_2X } from './tray-icon';

export interface TrayActions {
  isVisible(): boolean;
  isClickThrough(): boolean;
  toggle(): void;
  toggleClickThrough(): void;
  runCheck(): void;
  quit(): void;
  /** Значок — запасной путь обратно: полоску можно вернуть, даже если её кнопки не нажать. */
  session?(): { active: boolean; compact: boolean };
  expandSession?(): void;
  collapseSession?(): void;
  endSession?(): void;
}

export interface TrayItem { label: string; type?: 'checkbox' | 'separator'; checked?: boolean; click?: () => void }

export function trayMenuItems(actions: TrayActions): TrayItem[] {
  const session = actions.session?.();
  const sessionItems: TrayItem[] = session?.active
    ? [
        session.compact ? { label: strings.tray.expand, click: () => actions.expandSession?.() } : { label: strings.tray.collapse, click: () => actions.collapseSession?.() },
        { label: strings.tray.endSession, click: () => actions.endSession?.() },
      ]
    : session?.compact
      ? [{ label: strings.tray.expand, click: () => actions.expandSession?.() }]
      : [];
  return [
    ...sessionItems,
    { label: actions.isVisible() ? strings.tray.hide : strings.tray.show, click: () => actions.toggle() },
    { label: strings.tray.clickThrough, type: 'checkbox', checked: actions.isClickThrough(), click: () => actions.toggleClickThrough() },
    { label: strings.tray.check, click: () => actions.runCheck() },
    { label: '', type: 'separator' },
    { label: strings.tray.quit, click: () => actions.quit() },
  ];
}

function trayImage(platform: string) {
  const image = nativeImage.createFromDataURL(platform === 'darwin' ? TRAY_TEMPLATE_1X : TRAY_COLOR_1X);
  image.addRepresentation({ scaleFactor: 2, dataURL: platform === 'darwin' ? TRAY_TEMPLATE_2X : TRAY_COLOR_2X });
  if (platform === 'darwin') image.setTemplateImage(true);
  return image;
}

export class AppTray {
  private readonly tray: Tray;
  private menu: Menu | null = null;

  constructor(platform: string, private readonly actions: TrayActions) {
    this.tray = new Tray(trayImage(platform));
    this.tray.setToolTip(strings.appName);
    this.refresh();
  }

  /** Пересобирает меню: подпись «показать/скрыть» и галочка зависят от состояния окна. */
  refresh(): void {
    this.menu = Menu.buildFromTemplate(trayMenuItems(this.actions));
    this.tray.setContextMenu(this.menu);
  }

  /** Что сейчас написано в настоящем меню значка (а не в том, что собрали бы заново). */
  items(): { label: string; checked: boolean }[] {
    return (this.menu?.items ?? []).filter((item) => item.type !== 'separator').map((item) => ({ label: item.label, checked: item.checked }));
  }

  destroy(): void {
    this.tray.destroy();
  }
}
