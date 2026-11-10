import DOMPurify from 'dompurify';
import MarkdownIt from 'markdown-it';

// Текст модели недоверенный. Разметка HTML не принимается, ссылка становится текстом, картинка — подписью:
// ничего не открывается и не загружается, ответ на урок никуда не уводит.
const md = new MarkdownIt({ html: false, linkify: false, breaks: false });
md.renderer.rules.link_open = () => '<span class="md-link">';
md.renderer.rules.link_close = () => '</span>';
md.renderer.rules.image = (tokens, index) => md.utils.escapeHtml(tokens[index]?.content ?? '');

const ALLOWED_TAGS = ['p', 'br', 'hr', 'ul', 'ol', 'li', 'strong', 'em', 's', 'code', 'pre', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'span'];

export function renderMarkdown(text: string): string {
  return DOMPurify.sanitize(md.render(text), { ALLOWED_TAGS, ALLOWED_ATTR: ['class'] });
}

/** То же самое, но каждый блок помнит строку исходного текста: по ней видно, где преподаватель читает. */
export function renderMarkdownWithLines(text: string): string {
  const tokens = md.parse(text, {});
  for (const token of tokens) {
    if (token.map && token.nesting === 1) token.attrSet('data-line', String(token.map[0]));
  }
  return DOMPurify.sanitize(md.renderer.render(tokens, md.options, {}), { ALLOWED_TAGS, ALLOWED_ATTR: ['class', 'data-line'] });
}
