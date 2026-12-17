import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type Ref } from 'react';
import { hk } from './hotkey-labels';
import type { NotesOpenResult, NotesPosition, RecentNote } from '../shared/ipc';
import { TELEPROMPTER_SPEED_DEFAULT, TELEPROMPTER_SPEED_MAX, TELEPROMPTER_SPEED_MIN, TELEPROMPTER_SPEED_STEP } from '../shared/notes';
import { createEditorLines } from './editor-lines';
import { renderNotes } from './notes-render';
import { useAppStore } from './store';
import { strings } from './strings';
import { Tooltip } from './Tooltip';

const POSITION_REPORT_MS = 150;
// Заголовок считается «тем же», если стоит ближе этого к верху области: внутренний отступ и округление.
const HEADING_SLACK_PX = 8;
// Полоса сообщения отнимает строку у маленького окна, поэтому не висит вечно.
const MESSAGE_VISIBLE_MS = { info: 6000, error: 12000 };

/** Команды хоткеев: App не знает, как устроена вкладка внутри. */
export interface NotesHandle {
  scrollBy(delta: number): void;
  headingStep(direction: 1 | -1): void;
  toggleTeleprompter(): void;
  markNext(): void;
}

function topLine(view: HTMLElement): number {
  let line = 0;
  for (const block of view.querySelectorAll<HTMLElement>('[data-line]')) {
    if (block.offsetTop > view.scrollTop + 1) break;
    line = Number(block.dataset.line);
  }
  return line;
}

function lineAt(text: string, offset: number): number {
  let line = 0;
  for (let i = text.indexOf('\n'); i !== -1 && i < offset; i = text.indexOf('\n', i + 1)) line++;
  return line;
}

function RecentPanel({ onOpen, onClose }: { onOpen(path: string): void; onClose(): void }) {
  const [items, setItems] = useState<RecentNote[] | null>(null);
  useEffect(() => {
    void window.api.notesRecent().then(setItems);
  }, []);
  return (
    <section className="sheet" data-testid="recent-panel" role="dialog" aria-label={strings.notes.recentTitle}>
      <div className="sheet-head">
        <h2>{strings.notes.recentTitle}</h2>
        <button className="button-quiet" data-testid="recent-close" autoFocus={items?.length === 0} onClick={onClose}>
          {strings.buttons.closePanel}
        </button>
      </div>
      {items?.length === 0 && <p className="muted">{strings.notes.recentEmpty}</p>}
      {items?.map((item, index) => (
        <button className="recent-item" key={item.path} data-testid="recent-item" autoFocus={index === 0} onClick={() => onOpen(item.path)}>
          <span className="recent-name">{item.name}</span>
          <span className="recent-path">{item.path}</span>
        </button>
      ))}
    </section>
  );
}

export function NotesTab({ ref, warnings }: { ref: Ref<NotesHandle>; warnings: ReactNode }) {
  const notes = useAppStore((s) => s.notes);
  const message = useAppStore((s) => s.notesMessage);
  const setMessage = useAppStore((s) => s.setNotesMessage);
  const editNotes = useAppStore((s) => s.editNotes);
  const applyNotes = useAppStore((s) => s.applyNotes);
  // В полоске вкладка не на экране: прокрутка возвращается, когда окно развернут.
  const visible = useAppStore((s) => s.tab === 'notes' && !s.session.compact);
  const sheet = useAppStore((s) => s.sheet);
  const setSheet = useAppStore((s) => s.setSheet);
  const settings = useAppStore((s) => s.settings);
  const setSettings = useAppStore((s) => s.setSettings);
  const fontSize = settings?.fontSize;
  const speed = settings?.teleprompterSpeed ?? TELEPROMPTER_SPEED_DEFAULT;

  const [running, setRunning] = useState(false);
  const viewRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const positionRef = useRef<NotesPosition>({ line: 0, scrollTop: 0, editorScrollTop: 0, cursor: 0 });
  const appliedRevision = useRef<number | null>(null);
  const reportTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const moveFocus = useRef<'editor' | 'view' | null>(null);
  const editorTopLine = useRef(createEditorLines());
  const speedRef = useRef(speed);
  speedRef.current = speed;

  const hasNote = notes?.path != null;
  const editing = notes?.editing === true;
  const revision = notes?.revision;
  const text = notes?.text ?? '';
  const kind = notes?.kind ?? 'text';
  const marks = notes?.marks;
  const language = useAppStore((s) => s.settings?.language);

  // Пока идёт правка, вид не показан: разбирать мегабайт на каждое нажатие незачем.
  const html = useMemo(() => (hasNote && !editing ? renderNotes(text, kind) : ''), [hasNote, editing, text, kind, language]);

  // В редакторе подсказкам важно то, что на экране: при прокрутке это верхняя видимая строка, при правке — строка курсора.
  const reportPosition = (cause: 'scroll' | 'caret' = 'scroll') => {
    const position = positionRef.current;
    const editor = editorRef.current;
    const view = viewRef.current;
    if (editor) {
      const line = cause === 'caret' ? lineAt(editor.value, editor.selectionStart) : editorTopLine.current(editor);
      positionRef.current = { ...position, editorScrollTop: editor.scrollTop, cursor: editor.selectionStart, line };
    } else if (view) {
      positionRef.current = { ...position, scrollTop: view.scrollTop, line: topLine(view) };
    }
    if (reportTimer.current) clearTimeout(reportTimer.current);
    reportTimer.current = setTimeout(() => void window.api.notesSetPosition(positionRef.current), POSITION_REPORT_MS);
  };

  // Положение возвращается, когда область на экране: у скрытой вкладки прокрутку задать нельзя.
  useLayoutEffect(() => {
    if (notes && appliedRevision.current !== revision) {
      positionRef.current = notes.position;
      appliedRevision.current = revision ?? null;
    }
    if (!visible) return;
    const position = positionRef.current;
    if (editorRef.current) {
      editorRef.current.scrollTop = position.editorScrollTop;
      editorRef.current.setSelectionRange(position.cursor, position.cursor);
    } else if (viewRef.current) {
      viewRef.current.scrollTop = position.scrollTop;
    }
    if (moveFocus.current === 'editor') editorRef.current?.focus();
    if (moveFocus.current === 'view') viewRef.current?.focus();
    moveFocus.current = null;
  }, [visible, revision, editing, html]);

  // Другой размер шрифта сдвигает всё: держим на месте тот же блок, а не те же пиксели.
  const appliedFont = useRef(fontSize);
  useLayoutEffect(() => {
    const before = appliedFont.current;
    appliedFont.current = fontSize;
    const view = viewRef.current;
    if (before === undefined || before === fontSize || !view || !visible || positionRef.current.line === 0) return;
    let target: HTMLElement | null = null;
    for (const block of view.querySelectorAll<HTMLElement>('[data-line]')) {
      if (Number(block.dataset.line) > positionRef.current.line) break;
      target = block;
    }
    if (target) view.scrollTop = target.offsetTop;
  }, [fontSize]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const done = new Set(marks ?? []);
    view.querySelectorAll<HTMLInputElement>('input[data-mark]').forEach((box) => {
      box.checked = done.has(box.dataset.mark ?? '');
      box.closest('li')?.classList.toggle('md-done', box.checked);
    });
  }, [html, marks]);

  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(null), MESSAGE_VISIBLE_MS[message.kind]);
    return () => clearTimeout(timer);
  }, [message, setMessage]);

  useEffect(() => {
    if (!visible || editing || !hasNote) setRunning(false);
  }, [visible, editing, hasNote]);

  useEffect(() => {
    if (!running) return;
    let frame = 0;
    let last = performance.now();
    let pending = 0;
    const step = (now: number) => {
      const view = viewRef.current;
      if (!view) return;
      // Прокрутка целая: дробная часть копится, иначе на малой скорости текст не сдвинется никогда.
      pending += (speedRef.current * (now - last)) / 1000;
      last = now;
      const whole = Math.floor(pending);
      if (whole >= 1) {
        view.scrollTop += whole;
        pending -= whole;
        positionRef.current = { ...positionRef.current, scrollTop: view.scrollTop };
      }
      if (view.scrollTop + view.clientHeight >= view.scrollHeight - 1) {
        setRunning(false);
        return;
      }
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [running]);

  useImperativeHandle(
    ref,
    (): NotesHandle => ({
      // После каждой команды положение запоминается сразу: событие scroll придёт только в следующем кадре,
      // а хоткей смены вкладки может успеть раньше, и у скрытой области прокрутку уже не прочитать.
      scrollBy: (delta) => {
        (editorRef.current ?? viewRef.current)?.scrollBy({ top: delta });
        reportPosition('scroll');
      },
      headingStep: (direction) => {
        const view = viewRef.current;
        if (!view) return;
        const headings = [...view.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6')];
        const top = view.scrollTop;
        if (direction > 0) {
          const next = headings.find((h) => h.offsetTop > top + HEADING_SLACK_PX);
          if (next) view.scrollTo({ top: next.offsetTop });
        } else {
          const earlier = headings.filter((h) => h.offsetTop < top - HEADING_SLACK_PX);
          // Перед первым заголовком тоже может быть текст: к нему и возвращаемся.
          view.scrollTo({ top: earlier.length > 1 ? (earlier.at(-1)?.offsetTop ?? 0) : 0 });
        }
        reportPosition();
      },
      toggleTeleprompter: () => {
        if (hasNote && !editing) setRunning((on) => !on);
      },
      markNext: () => {
        const view = viewRef.current;
        if (!view) return;
        const open = [...view.querySelectorAll<HTMLInputElement>('input[data-mark]')].filter((box) => !box.checked);
        const target = open.find((box) => (box.closest('li') as HTMLElement).offsetTop >= view.scrollTop) ?? open[0];
        if (target?.dataset.mark) void window.api.notesToggleMark(target.dataset.mark);
      },
    }),
    [hasNote, editing],
  );

  const handleOpenResult = (result: NotesOpenResult) => {
    if (result.ok) applyNotes(result.state);
    if (result.ok || result.error === 'cancelled') setMessage(null);
    else setMessage({ kind: 'error', text: strings.notes.openErrors[result.error] });
  };

  const toggleEditing = () => {
    moveFocus.current = editing ? 'view' : 'editor';
    void window.api.notesSetEditing(!editing);
  };

  const onEditorKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
    // Первый Esc закрывает редактор; ввод возвращается предыдущему приложению только следующим.
    event.preventDefault();
    event.stopPropagation();
    toggleEditing();
  };

  const onSpeedChange = (event: ChangeEvent<HTMLInputElement>) => {
    const teleprompterSpeed = Number(event.target.value);
    if (settings) setSettings({ ...settings, teleprompterSpeed });
    void window.api.setSettings({ teleprompterSpeed });
  };

  const state = !hasNote ? 'empty' : notes?.dirty ? 'unsaved' : editing ? 'edit' : 'view';

  return (
    <section className="notes" data-testid="notes-tab" data-state={state} role="tabpanel" aria-label={strings.notes.label} hidden={!visible}>
      <div className="notes-toolbar">
        <Tooltip text={strings.notes.openTip}>
          <button
            className="button-action"
            data-testid="notes-open"
            onClick={() => {
              void window.api.notesPickFile().then(handleOpenResult);
            }}
          >
            {strings.notes.open}
          </button>
        </Tooltip>
        <button className="button-action" data-testid="notes-recent" onClick={() => setSheet('recent')}>
          {strings.notes.recent}
        </button>
        <Tooltip text={strings.notes.editTip}>
          <button className="button-action" data-testid="notes-edit" disabled={!hasNote} aria-pressed={editing} onClick={toggleEditing}>
            {editing ? strings.notes.view : strings.notes.edit}
          </button>
        </Tooltip>
        <Tooltip text={strings.notes.teleprompterTip(hk('teleprompter'))}>
          <button className={`button-action${running ? ' button-stop' : ''}`} data-testid="teleprompter-toggle" disabled={!hasNote || editing} onClick={() => setRunning((on) => !on)}>
            {running ? strings.notes.teleprompterStop : strings.notes.teleprompterStart}
          </button>
        </Tooltip>
        <Tooltip text={strings.notes.speed}>
          <label className="teleprompter-speed">
            <input
              type="range"
              data-testid="teleprompter-speed"
              min={TELEPROMPTER_SPEED_MIN}
              max={TELEPROMPTER_SPEED_MAX}
              step={TELEPROMPTER_SPEED_STEP}
              value={speed}
              aria-label={strings.notes.speed}
              onChange={onSpeedChange}
            />
            <output data-testid="teleprompter-speed-value">{strings.notes.speedValue(speed)}</output>
          </label>
        </Tooltip>
        <span className="notes-name" data-testid="notes-name">
          {notes?.name ?? ''}
        </span>
        {hasNote && (notes?.dirty || editing) && (
          <span className={`notes-save-state${notes?.dirty ? ' notes-save-state-dirty' : ''}`} data-testid="notes-save-state" role="status">
            {notes?.dirty ? strings.notes.unsaved : strings.notes.saved}
          </span>
        )}
      </div>

      {warnings}
      {message?.kind === 'error' && (
        <p className="warning notes-banner" data-testid="notes-error" role="alert">
          {message.text}
        </p>
      )}
      {message?.kind === 'info' && (
        <p className="caveat notes-banner" data-testid="notes-info" role="status">
          {message.text}
        </p>
      )}
      {notes?.saveError && (
        <p className="warning notes-banner" data-testid="notes-save-error" role="alert">
          {strings.notes.saveErrors[notes.saveError]}
        </p>
      )}
      {notes?.conflict && (
        <div className="warning notes-banner notes-conflict" data-testid="notes-conflict" role="alert">
          <span>{strings.notes.conflict[notes.conflict]}</span>
          <span className="row">
            <button className="button-quiet" data-testid="conflict-mine" onClick={() => void window.api.notesResolveConflict('mine')}>
              {strings.notes.conflict.keepMine}
            </button>
            <button className="button-quiet" data-testid="conflict-disk" onClick={() => void window.api.notesResolveConflict('disk')}>
              {strings.notes.conflict.takeDisk[notes.conflict]}
            </button>
          </span>
        </div>
      )}

      {!hasNote && (
        <div className="notes-empty" data-testid="notes-empty">
          <p className="notes-empty-title">{strings.notes.empty}</p>
          <p>{strings.notes.emptyWhat}</p>
          <div className="row">
            <button className="button-action" data-testid="notes-empty-open" onClick={() => void window.api.notesPickFile().then(handleOpenResult)}>
              {strings.notes.emptyOpen}
            </button>
            <Tooltip text={strings.notes.pasteTip}>
              <button
                className="button-action"
                data-testid="notes-paste"
                onClick={() => {
                  moveFocus.current = 'editor';
                  void window.api.notesNewText().then(handleOpenResult);
                }}
              >
                {strings.notes.paste}
              </button>
            </Tooltip>
          </div>
          <p className="muted">{strings.notes.emptyHelp(strings.notes.open, `${hk('headingPrevious')} ${hk('headingNext').slice(-1)}`, hk('teleprompter'), hk('markNext'))}</p>
        </div>
      )}
      {hasNote && !editing && (
        <div
          className="notes-view markdown"
          ref={viewRef}
          data-testid="notes-view"
          tabIndex={0}
          aria-label={strings.notes.label}
          dangerouslySetInnerHTML={{ __html: html }}
          onScroll={() => reportPosition('scroll')}
          // onClick, а не onChange: React не следит за значением полей внутри готового HTML. Пробел — тоже click.
          onClick={(event) => {
            const mark = (event.target as HTMLElement).dataset.mark;
            if (mark) void window.api.notesToggleMark(mark);
          }}
        />
      )}
      {hasNote && editing && (
        <textarea
          className="notes-editor"
          ref={editorRef}
          data-testid="notes-editor"
          value={text}
          spellCheck={false}
          aria-label={strings.notes.editorLabel}
          onChange={(event) => {
            editNotes(event.target.value);
            reportPosition('caret');
          }}
          onScroll={() => reportPosition('scroll')}
          onSelect={() => reportPosition('caret')}
          onKeyDown={onEditorKeyDown}
        />
      )}

      {sheet === 'recent' && (
        <RecentPanel
          onClose={() => setSheet(null)}
          onOpen={(path) => {
            setSheet(null);
            void window.api.notesOpenRecent(path).then(handleOpenResult);
          }}
        />
      )}
    </section>
  );
}
