import {
  cloneElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type HTMLAttributes,
  type PointerEvent,
  type ReactElement,
} from 'react';
import { createPortal } from 'react-dom';
import { useAppStore } from './store';
import { placeTooltip } from './tooltip-position';

const HOVER_DELAY_MS = 250;

function Bubble({ text, anchor }: { text: string; anchor: HTMLElement }) {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!ref.current) return;
    const { width, height } = ref.current.getBoundingClientRect();
    setPosition(placeTooltip(anchor.getBoundingClientRect(), { width, height }, { width: innerWidth, height: innerHeight }));
  }, [anchor]);

  return (
    <div
      ref={ref}
      className="tooltip"
      role="tooltip"
      data-testid="tooltip"
      style={{ left: position?.left ?? 0, top: position?.top ?? 0, visibility: position ? 'visible' : 'hidden' }}
    >
      {text}
    </div>
  );
}

/**
 * Подсказка вместо атрибута `title`: тот Chromium рисует отдельным системным окном,
 * и защита от захвата на него не распространяется. Эта живёт внутри защищённого окна.
 */
export function Tooltip({ text, children }: { text: string; children: ReactElement<HTMLAttributes<HTMLElement>> }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clickThrough = useAppStore((s) => s.windowState.clickThrough);

  const close = useCallback(() => {
    clearTimeout(timer.current);
    setAnchor(null);
  }, []);

  useEffect(() => () => clearTimeout(timer.current), []);

  // Сквозные клики и скрытое окно не присылают ухода мыши: без этого подсказка залипла бы.
  useEffect(() => {
    if (clickThrough) close();
  }, [clickThrough, close]);

  useEffect(() => {
    if (!anchor) return;
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    document.addEventListener('visibilitychange', close);
    return () => {
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
      document.removeEventListener('visibilitychange', close);
    };
  }, [anchor, close]);

  const own = children.props;
  const anchorProps: HTMLAttributes<HTMLElement> = {
    'aria-description': text,
    onPointerEnter: (event: PointerEvent<HTMLElement>) => {
      own.onPointerEnter?.(event);
      const element = event.currentTarget;
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setAnchor(element), HOVER_DELAY_MS);
    },
    onPointerLeave: (event: PointerEvent<HTMLElement>) => {
      own.onPointerLeave?.(event);
      close();
    },
    // Нажатая кнопка проверки выключается, и ухода мыши от неё уже не придёт.
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      own.onPointerDown?.(event);
      close();
    },
    onFocus: (event: FocusEvent<HTMLElement>) => {
      own.onFocus?.(event);
      if (event.currentTarget.matches(':focus-visible')) setAnchor(event.currentTarget);
    },
    onBlur: (event: FocusEvent<HTMLElement>) => {
      own.onBlur?.(event);
      close();
    },
  };

  return (
    <>
      {cloneElement(children, anchorProps)}
      {anchor && !clickThrough && createPortal(<Bubble key={text} text={text} anchor={anchor} />, document.body)}
    </>
  );
}
