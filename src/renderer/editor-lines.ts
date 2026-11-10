/**
 * Какая строка файла вверху редактора. Строка файла переносится на несколько строк экрана, поэтому
 * scrollTop на высоту строки не делится: высоты меряются копией текста с теми же шрифтом и шириной.
 */
export function createEditorLines(): (editor: HTMLTextAreaElement) => number {
  let key = '';
  let cachedValue = '';
  let tops: number[] = [];

  const measure = (editor: HTMLTextAreaElement): number[] => {
    const style = getComputedStyle(editor);
    const mirror = document.createElement('div');
    mirror.setAttribute('aria-hidden', 'true');
    mirror.style.cssText = `position:absolute;visibility:hidden;top:0;left:0;height:auto;white-space:pre-wrap;overflow-wrap:break-word;box-sizing:border-box;`;
    mirror.style.width = `${editor.clientWidth}px`;
    mirror.style.padding = style.padding;
    mirror.style.font = style.font;
    mirror.style.lineHeight = style.lineHeight;
    mirror.style.letterSpacing = style.letterSpacing;
    const lines = editor.value.split('\n');
    const fragment = document.createDocumentFragment();
    for (const line of lines) {
      const row = document.createElement('div');
      // У пустой строки своя высота: без символа блок схлопнулся бы.
      row.textContent = line === '' ? '​' : line;
      fragment.append(row);
    }
    mirror.append(fragment);
    (editor.parentElement ?? document.body).append(mirror);
    const measured = [...mirror.children].map((row) => (row as HTMLElement).offsetTop);
    mirror.remove();
    return measured;
  };

  return (editor) => {
    const nextKey = `${editor.clientWidth}|${getComputedStyle(editor).fontSize}`;
    if (nextKey !== key || cachedValue !== editor.value) {
      key = nextKey;
      cachedValue = editor.value;
      tops = measure(editor);
    }
    let low = 0;
    let high = tops.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if ((tops[middle] ?? 0) <= editor.scrollTop + 1) low = middle;
      else high = middle - 1;
    }
    return low;
  };
}
