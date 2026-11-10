// Обычный текст (.txt) показывается как есть: звёздочки и решётки там не разметка. Чистая логика, без DOM.

const BULLET = /^\s*[-*•]\s+(.*)$/;
const NUMBERED = /^\s*\d+[.)]\s+/;

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Строка → абзац, строка с маркером → пункт плана, который можно отметить. data-line — строка файла с 0. */
export function plainTextToHtml(text: string): string {
  const out: string[] = [];
  let inList = false;
  const closeList = () => {
    if (inList) out.push('</ul>');
    inList = false;
  };
  text.split(/\r?\n/).forEach((line, index) => {
    if (line.trim() === '') {
      closeList();
      return;
    }
    const bullet = BULLET.exec(line);
    if (bullet || NUMBERED.test(line)) {
      if (!inList) out.push('<ul class="plain-list">');
      inList = true;
      out.push(`<li data-line="${index}">${escapeHtml(bullet?.[1] ?? line.trim())}</li>`);
      return;
    }
    closeList();
    out.push(`<p data-line="${index}">${escapeHtml(line)}</p>`);
  });
  closeList();
  return out.join('');
}
