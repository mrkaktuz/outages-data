/**
 * DTEK "Увага" banner (`.m-attention__text` blocks on /ua/shutdowns): turns the
 * blocks' HTML into stable plain text. Used both for the live DOM and for the
 * inline-HTML fallback, so the same page yields byte-identical text either way.
 */

/** Longest banner text we publish. */
export const NOTICE_MAX_LENGTH = 4000;

const NAMED_ENTITIES = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  laquo: '«',
  raquo: '»',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  bdquo: '„',
  shy: '',
  times: '×',
  deg: '°',
  numero: '№',
};

function fromCodePoint(code) {
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
    return '�';
  }
  return String.fromCodePoint(code);
}

/** Decode HTML entities; malformed numeric ones become U+FFFD, unknown names stay as-is. */
export function decodeEntities(text) {
  return text.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, body) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      return fromCodePoint(parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10));
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named === undefined ? whole : named;
  });
}

/** One block's HTML → plain text (line breaks only where the markup puts them). */
export function blockToText(html) {
  return decodeEntities(
    String(html)
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/\s+/g, ' ') // source formatting is not text
      .replace(/<br\b[^>]*>/gi, '\n')
      .replace(/<\/(p|div|li|h[1-6])\s*>/gi, '\n')
      .replace(/<[^>]*>/g, ''),
  )
    .split('\n')
    .map((line) => line.replace(/[^\S\n]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Blocks' HTML → banner text: empty blocks dropped, duplicates once, capped. */
export function noticeText(blocks) {
  const seen = new Set();
  for (const block of blocks || []) {
    const text = blockToText(block);
    if (text) seen.add(text);
  }
  return [...seen].join('\n\n').slice(0, NOTICE_MAX_LENGTH).trim();
}

const DIV_OPEN_RE = /<div\b[^>]*>/gi;
const CLASS_ATTR_RE = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;

const isAttentionOpen = (tag) => {
  const m = CLASS_ATTR_RE.exec(tag);
  return Boolean(m) && (m[1] ?? m[2] ?? m[3]).split(/\s+/).includes('m-attention__text');
};

/** Inner HTML of every `div.m-attention__text` in raw HTML (nested divs balanced). */
export function extractAttentionBlocks(html) {
  const blocks = [];
  if (!html) return blocks;
  const opener = new RegExp(DIV_OPEN_RE.source, 'gi');
  let open;
  while ((open = opener.exec(html))) {
    if (!isAttentionOpen(open[0])) continue;
    const start = open.index + open[0].length;
    const tag = /<(\/?)div\b[^>]*>/gi;
    tag.lastIndex = start;
    let depth = 1;
    let m;
    while (depth > 0 && (m = tag.exec(html))) depth += m[1] ? -1 : 1;
    if (depth > 0) break; // unterminated — ignore the rest
    blocks.push(html.slice(start, m.index));
    opener.lastIndex = tag.lastIndex;
  }
  return blocks;
}
