// YAML embed engine: parser, serializer, validator and editor helpers for the embed YAML editor.
// This file is isomorphic on purpose: no Node.js, discord.js or third-party imports, because the
// dashboard imports it in the browser straight from /embed-yaml.js. Keep it dependency-free.

const MAX_DEPTH = 64;
const MAX_FLOW_LINES = 200;
const MAX_EMBED_CHARS = 6000;
const MAX_EMBEDS = 10;
const MAX_FIELDS = 25;
const MAX_BUTTONS = 5;
const NOTHING = Symbol('nothing');

// A # followed by 3, 6 or 8 hex digits is a color, not the start of a comment.
const COLOR_TOKEN_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?=$|[\s,}\]])/;

const EMBED_KEYS = [
  'title',
  'title_url',
  'titleUrl',
  'url',
  'description',
  'desc',
  'color',
  'colour',
  'author',
  'author_name',
  'authorName',
  'author_icon',
  'authorIcon',
  'author_url',
  'authorUrl',
  'thumbnail',
  'thumbnail_url',
  'thumbnailUrl',
  'image',
  'image_url',
  'imageUrl',
  'fields',
  'footer',
  'footer_text',
  'footerText',
  'footer_icon',
  'footerIcon',
  'timestamp',
];

const TOP_LEVEL_KEYS = ['content', 'embed', 'embeds', 'buttons', ...EMBED_KEYS];

const BUTTON_KEYS = ['label', 'text', 'style', 'type', 'url', 'link', 'emoji', 'id', 'custom_id', 'customId'];

export class YamlError extends Error {
  constructor(message, { line = 1, column = 1, snippet = '' } = {}) {
    super(message);
    this.name = 'YamlError';
    this.line = Number.isInteger(line) && line > 0 ? line : 1;
    this.column = Number.isInteger(column) && column > 0 ? column : 1;
    this.snippet = snippet;
  }
}

// ---- Small helpers ---------------------------------------------------------------------------

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function pad(indent) {
  return ' '.repeat(Math.max(0, indent));
}

function truncate(value, max = 80) {
  const text = String(value);
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

function joinPath(base, key) {
  return base ? `${base}.${key}` : key;
}

function firstDefined(object, keys) {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(object, key) && object[key] !== undefined) {
      return { key, value: object[key] };
    }
  }
  return null;
}

function warnUnknownKeys(validator, object, known, label) {
  for (const key of Object.keys(object)) {
    if (!known.includes(key)) validator.warn(`${label} has an unknown key "${key}", so it was ignored.`);
  }
}

function resolvePlain(text) {
  const value = text.trim();
  if (value === '') return null;
  const lower = value.toLowerCase();
  if (value === '~' || lower === 'null') return null;
  if (lower === 'true') return true;
  if (lower === 'false') return false;
  if (/^[-+]?\d+$/.test(value)) {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : value;
  }
  if (
    /^[-+]?(?:\d+\.\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(value) ||
    /^[-+]?\d+[eE][-+]?\d+$/.test(value)
  ) {
    const number = Number(value);
    if (Number.isFinite(number)) return number;
  }
  return value;
}

// ---- Lexing helpers --------------------------------------------------------------------------

// Removes a trailing comment while respecting quotes and hex colors (#8fd14f stays a color).
function stripComment(text) {
  let single = false;
  let double = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (single) {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i++;
          continue;
        }
        single = false;
      }
      continue;
    }
    if (double) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') double = false;
      continue;
    }
    if (ch === "'") {
      single = true;
      continue;
    }
    if (ch === '"') {
      double = true;
      continue;
    }
    if (ch === '#') {
      const previous = i === 0 ? '' : text[i - 1];
      if (i === 0 || previous === ' ' || previous === '\t') {
        const color = COLOR_TOKEN_RE.exec(text.slice(i));
        if (color) {
          i += color[0].length - 1;
          continue;
        }
        return text.slice(0, i);
      }
    }
  }
  return text;
}

// Index of the "key: value" colon (outside quotes), or -1 when this line is a plain scalar.
function findSeparator(text) {
  let single = false;
  let double = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (single) {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i++;
          continue;
        }
        single = false;
      }
      continue;
    }
    if (double) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') double = false;
      continue;
    }
    if (ch === "'") {
      single = true;
      continue;
    }
    if (ch === '"') {
      double = true;
      continue;
    }
    if (i === 0 && (ch === '[' || ch === '{')) return -1;
    if (ch === '#') {
      const previous = i === 0 ? '' : text[i - 1];
      if (i === 0 || previous === ' ' || previous === '\t') {
        const color = COLOR_TOKEN_RE.exec(text.slice(i));
        if (color) {
          i += color[0].length - 1;
          continue;
        }
        return -1;
      }
    }
    if (ch === ':' && (i + 1 >= text.length || text[i + 1] === ' ' || text[i + 1] === '\t')) {
      return i;
    }
  }
  return -1;
}

function isSeqItem(text) {
  return text === '-' || text.startsWith('- ') || text.startsWith('-\t');
}

function flowBalance(text) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (quote === '"') {
        if (ch === '\\') {
          i++;
          continue;
        }
        if (ch === '"') quote = null;
      } else if (ch === "'") {
        if (text[i + 1] === "'") {
          i++;
          continue;
        }
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') depth--;
  }
  return { depth, quote };
}

function foldBlockLines(lines) {
  if (lines.length === 0) return '';
  let out = lines[0];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    const previous = lines[i - 1];
    if (line === '') out += '\n';
    else if (previous === '') out += line;
    else if (line.startsWith(' ') || line.startsWith('\t') || previous.startsWith(' ') || previous.startsWith('\t')) {
      out += `\n${line}`;
    } else out += ` ${line}`;
  }
  return out;
}

function chompBlock(body, chomp) {
  if (body === '') return '';
  if (chomp === 'strip') return body.replace(/\n+$/, '');
  if (chomp === 'keep') return `${body}\n`;
  return `${body.replace(/\n+$/, '')}\n`;
}

// ---- Parser ----------------------------------------------------------------------------------

class Parser {
  constructor(source) {
    const normalized = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    this.lines = normalized.split('\n');
    // A trailing newline is the end of the last line, not an extra empty line.
    if (this.lines.length > 1 && this.lines[this.lines.length - 1] === '' && normalized.endsWith('\n')) {
      this.lines.pop();
    }
    this.i = 0;
    this.depth = 0;
    this.locations = new Map();
  }

  fail(message, lineNo, column) {
    const index = Math.min(Math.max((Number.isInteger(lineNo) ? lineNo : 1) - 1, 0), this.lines.length - 1);
    const line = this.lines[index] ?? '';
    throw new YamlError(message, {
      line: index + 1,
      column: Number.isInteger(column) && column > 0 ? column : 1,
      snippet: truncate(line, 160),
    });
  }

  indentAt(index) {
    const raw = this.lines[index] ?? '';
    let count = 0;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (ch === ' ') count++;
      else if (ch === '\t') this.fail("Tabs can't be used for indentation. Use spaces.", index + 1, i + 1);
      else break;
    }
    return count;
  }

  skipIgnorable() {
    for (;;) {
      if (this.i >= this.lines.length) return;
      const trimmed = this.lines[this.i].trim();
      if (trimmed === '' || trimmed.startsWith('#')) this.i++;
      else return;
    }
  }

  parse() {
    this.skipIgnorable();
    while (this.i < this.lines.length) {
      const trimmed = this.lines[this.i].trim();
      if (trimmed === '---') {
        this.i++;
        this.skipIgnorable();
        continue;
      }
      if (trimmed.startsWith('---')) this.fail('The document marker "---" must be on its own line.', this.i + 1, 1);
      break;
    }

    this.locations.set('', { line: 1, column: 1 });
    this.skipIgnorable();
    if (this.i >= this.lines.length) return { value: null, locations: this.locations };

    const indent = this.indentAt(this.i);
    const value = this.parseBlock(indent, '');
    this.skipIgnorable();

    if (this.i < this.lines.length) {
      const trimmed = this.lines[this.i].trim();
      if (trimmed === '...') {
        this.i++;
        this.skipIgnorable();
        if (this.i < this.lines.length) {
          this.fail('Only one YAML document is supported. Remove everything after "...".', this.i + 1, 1);
        }
        return { value, locations: this.locations };
      }
      if (trimmed === '---') this.fail('Only one YAML document is supported. Remove the second "---".', this.i + 1, 1);
      this.fail('Unexpected content here. Check the indentation: every line must belong to a key, a list item or a block of text.', this.i + 1, 1);
    }

    return { value, locations: this.locations };
  }

  parseBlock(indent, path) {
    this.skipIgnorable();
    if (this.i >= this.lines.length) return null;
    const current = this.indentAt(this.i);
    if (current < indent) return null;
    if (current > indent) {
      this.fail('Unexpected indentation. This line is more indented than the line above it.', this.i + 1, current + 1);
    }
    const text = this.lines[this.i].slice(current);
    if (isSeqItem(text)) return this.parseSequence(current, path);
    if (findSeparator(text) !== -1) return this.parseMapping(current, path);
    if (/^[A-Za-z_][A-Za-z0-9_-]*:/.test(text) && !text.includes('://')) {
      this.fail("Put a space after the ':' in this line, like \"key: value\".", this.i + 1, current + text.indexOf(':') + 1);
    }
    return this.parseScalarBlock(current, path);
  }

  parseScalarBlock(indent, path) {
    const lineNo = this.i + 1;
    const text = stripComment(this.lines[this.i].slice(indent)).trim();
    this.i++;
    if (text === '') return null;
    let value;
    if (text[0] === '|' || text[0] === '>') {
      value = this.parseBlockScalar(text, indent, lineNo, indent + 1);
    } else if (text[0] === '[' || text[0] === '{') {
      value = this.parseFlow(text, lineNo, indent + 1);
    } else {
      value = this.parseScalar(text, lineNo, indent + 1);
    }
    this.skipIgnorable();
    if (this.i < this.lines.length) {
      const nextIndent = this.indentAt(this.i);
      if (nextIndent >= indent) {
        this.fail('Unexpected line here. A single value cannot be followed by more text.', this.i + 1, nextIndent + 1);
      }
    }
    return value;
  }

  parseMapping(indent, path, seed = null) {
    this.depth++;
    if (this.depth > MAX_DEPTH) this.fail('The YAML is nested too deeply.', seed ? seed.lineNo : this.i + 1, 1);
    try {
      const result = {};
      const seen = new Set();
      let pending = seed;
      for (;;) {
        let text;
        let lineNo;
        let column;
        if (pending) {
          ({ text, lineNo, column } = pending);
          pending = null;
        } else {
          this.skipIgnorable();
          if (this.i >= this.lines.length) break;
          const current = this.indentAt(this.i);
          if (current < indent) break;
          if (current > indent) {
            this.fail('Unexpected indentation. Line up this key with the key above it.', this.i + 1, current + 1);
          }
          text = this.lines[this.i].slice(current);
          lineNo = this.i + 1;
          column = current + 1;
          if (text === '---' || text === '...') break;
          if (isSeqItem(text)) {
            this.fail('A list item cannot appear here. Put it under a key, or line it up with the other items.', lineNo, column);
          }
          this.i++;
        }

        const entry = this.parseEntry(text, lineNo, column);
        const keyPath = joinPath(path, entry.key);
        if (seen.has(entry.key)) {
          this.fail(`Duplicate key "${entry.key}". Each key can appear only once in a mapping.`, lineNo, entry.keyColumn);
        }
        seen.add(entry.key);
        this.locations.set(keyPath, { line: lineNo, column: entry.keyColumn });

        if (entry.valueText === '') {
          const nested = this.parseNestedValue(indent, keyPath, true);
          result[entry.key] = nested === NOTHING ? null : nested;
        } else if (entry.valueText[0] === '|' || entry.valueText[0] === '>') {
          result[entry.key] = this.parseBlockScalar(
            entry.valueText,
            indent,
            lineNo,
            entry.valueColumn,
          );
        } else if (entry.valueText[0] === '[' || entry.valueText[0] === '{') {
          result[entry.key] = this.parseFlow(entry.valueText, lineNo, entry.valueColumn);
        } else {
          result[entry.key] = this.parseScalar(entry.valueText, lineNo, entry.valueColumn);
        }
      }
      return result;
    } finally {
      this.depth--;
    }
  }

  parseSequence(indent, path, seed = null) {
    this.depth++;
    if (this.depth > MAX_DEPTH) this.fail('The YAML is nested too deeply.', seed ? seed.lineNo : this.i + 1, 1);
    try {
      const result = [];
      let pending = seed;
      for (;;) {
        let text;
        let lineNo;
        let column;
        if (pending) {
          ({ text, lineNo, column } = pending);
          pending = null;
        } else {
          this.skipIgnorable();
          if (this.i >= this.lines.length) break;
          const current = this.indentAt(this.i);
          if (current < indent) break;
          if (current > indent) {
            this.fail('Unexpected indentation. Line up this list item with the item above it.', this.i + 1, current + 1);
          }
          text = this.lines[this.i].slice(current);
          if (text === '---' || text === '...') break;
          if (!isSeqItem(text)) break;
          lineNo = this.i + 1;
          column = current + 1;
          this.i++;
        }

        let offset = 1;
        while (offset < text.length && (text[offset] === ' ' || text[offset] === '\t')) offset++;
        const content = stripComment(text.slice(offset)).trim();
        const contentColumn = column + offset;
        const itemIndent = contentColumn - 1;
        const itemPath = joinPath(path, String(result.length));
        this.locations.set(itemPath, { line: lineNo, column });

        if (content === '') {
          const nested = this.parseNestedValue(indent, itemPath, false);
          result.push(nested === NOTHING ? null : nested);
        } else if (content[0] === '|' || content[0] === '>') {
          result.push(this.parseBlockScalar(content, indent, lineNo, contentColumn));
        } else if (content[0] === '[' || content[0] === '{') {
          result.push(this.parseFlow(content, lineNo, contentColumn));
        } else if (isSeqItem(content)) {
          result.push(this.parseSequence(itemIndent, itemPath, { text: content, lineNo, column: contentColumn }));
        } else if (findSeparator(content) !== -1) {
          result.push(this.parseMapping(itemIndent, itemPath, { text: content, lineNo, column: contentColumn }));
        } else {
          result.push(this.parseScalar(content, lineNo, contentColumn));
        }
      }
      return result;
    } finally {
      this.depth--;
    }
  }

  parseNestedValue(parentIndent, path, allowSameIndentSequence) {
    this.skipIgnorable();
    if (this.i >= this.lines.length) return NOTHING;
    const current = this.indentAt(this.i);
    if (current > parentIndent) return this.parseBlock(current, path);
    if (allowSameIndentSequence && current === parentIndent) {
      const text = this.lines[this.i].slice(current);
      if (isSeqItem(text)) return this.parseSequence(current, path);
    }
    return NOTHING;
  }

  parseEntry(text, lineNo, column) {
    const separator = findSeparator(text);
    if (separator === -1) {
      const colon = text.indexOf(':');
      if (colon !== -1) this.fail("Put a space after the ':' in this line, like \"key: value\".", lineNo, column + colon);
      this.fail('Expected a "key: value" pair here.', lineNo, column);
    }
    const keyRaw = text.slice(0, separator);
    const trimmedKey = keyRaw.trim();
    if (trimmedKey === '') this.fail('Missing a key before ":".', lineNo, column + separator);
    if (trimmedKey.startsWith('?')) this.fail('Complex keys starting with "?" are not supported.', lineNo, column + separator);
    const keyColumn = column + (keyRaw.length - keyRaw.trimStart().length);
    const key = this.parseKey(trimmedKey, lineNo, keyColumn);
    let valueStart = separator + 1;
    while (valueStart < text.length && (text[valueStart] === ' ' || text[valueStart] === '\t')) valueStart++;
    const valueText = stripComment(text.slice(valueStart)).trim();
    return { key, valueText, valueColumn: column + valueStart, keyColumn };
  }

  parseKey(text, lineNo, column) {
    if (text[0] === '"' || text[0] === "'") {
      const value = this.parseScalar(text, lineNo, column);
      if (value === null || typeof value === 'object') this.fail('Keys must be text.', lineNo, column);
      return String(value);
    }
    return text;
  }

  parseScalar(text, lineNo, column) {
    const value = text.trim();
    if (value === '') return null;
    if (value[0] === '"') return this.parseDoubleQuoted(value, lineNo, column);
    if (value[0] === "'") return this.parseSingleQuoted(value, lineNo, column);
    return resolvePlain(value);
  }

  parseDoubleQuoted(text, lineNo, column) {
    let out = '';
    for (let i = 1; i < text.length; i++) {
      const ch = text[i];
      if (ch === '"') {
        const extra = text.slice(i + 1).trim();
        if (extra) this.fail(`Unexpected text after the closing quote: "${truncate(extra, 24)}".`, lineNo, column + i + 1);
        return out;
      }
      if (ch === '\\') {
        const esc = text[i + 1];
        if (esc === undefined) break;
        i++;
        switch (esc) {
          case '0': out += '\0'; break;
          case 'a': out += '\x07'; break;
          case 'b': out += '\b'; break;
          case 't': out += '\t'; break;
          case '\t': out += '\t'; break;
          case 'n': out += '\n'; break;
          case 'v': out += '\v'; break;
          case 'f': out += '\f'; break;
          case 'r': out += '\r'; break;
          case 'e': out += '\x1b'; break;
          case ' ': out += ' '; break;
          case '"': out += '"'; break;
          case '/': out += '/'; break;
          case '\\': out += '\\'; break;
          case 'N': out += '\u0085'; break;
          case '_': out += '\u00a0'; break;
          case 'L': out += '\u2028'; break;
          case 'P': out += '\u2029'; break;
          case 'x': {
            const hex = text.slice(i + 1, i + 3);
            if (!/^[0-9a-fA-F]{2}$/.test(hex)) this.fail('Invalid \\x escape in this string.', lineNo, column + i - 1);
            out += String.fromCharCode(Number.parseInt(hex, 16));
            i += 2;
            break;
          }
          case 'u': {
            const hex = text.slice(i + 1, i + 5);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.fail('Invalid \\u escape in this string. Use four hex digits.', lineNo, column + i - 1);
            out += String.fromCharCode(Number.parseInt(hex, 16));
            i += 4;
            break;
          }
          case 'U': {
            const hex = text.slice(i + 1, i + 9);
            if (!/^[0-9a-fA-F]{8}$/.test(hex)) this.fail('Invalid \\U escape in this string. Use eight hex digits.', lineNo, column + i - 1);
            out += String.fromCodePoint(Number.parseInt(hex, 16));
            i += 8;
            break;
          }
          default:
            this.fail(`Unknown escape "\\${esc}". Use \\n, \\t, \\" or \\uXXXX.`, lineNo, column + i - 1);
        }
        continue;
      }
      out += ch;
    }
    this.fail('Unclosed double quote. Add a closing " on the same line, or use a | block for multi-line text.', lineNo, column);
  }

  parseSingleQuoted(text, lineNo, column) {
    let out = '';
    for (let i = 1; i < text.length; i++) {
      const ch = text[i];
      if (ch === "'") {
        if (text[i + 1] === "'") {
          out += "'";
          i++;
          continue;
        }
        const extra = text.slice(i + 1).trim();
        if (extra) this.fail(`Unexpected text after the closing quote: "${truncate(extra, 24)}".`, lineNo, column + i + 1);
        return out;
      }
      out += ch;
    }
    this.fail("Unclosed single quote. Add a closing ' on the same line.", lineNo, column);
  }

  parseBlockScalar(header, parentIndent, lineNo, column) {
    const kind = header[0];
    let chomp = 'clip';
    let explicit = 0;
    let chompSeen = false;
    let indentSeen = false;
    for (let i = 1; i < header.length; i++) {
      const ch = header[i];
      if (ch === ' ' || ch === '\t') continue;
      if (ch === '+' || ch === '-') {
        if (chompSeen) this.fail('The block scalar has two chomping indicators. Use one of - or +.', lineNo, column + i);
        chompSeen = true;
        chomp = ch === '+' ? 'keep' : 'strip';
        continue;
      }
      if (ch >= '1' && ch <= '9') {
        if (indentSeen) this.fail('The block scalar has two indentation indicators.', lineNo, column + i);
        indentSeen = true;
        explicit = Number(ch);
        continue;
      }
      this.fail(`Block scalars use only | or > with an optional - or +. Remove "${truncate(header.slice(i), 24)}".`, lineNo, column + i);
    }

    let contentIndent = explicit ? parentIndent + explicit : -1;
    const rawLines = [];
    while (this.i < this.lines.length) {
      const raw = this.lines[this.i];
      if (raw.trim() === '') {
        rawLines.push('');
        this.i++;
        continue;
      }
      const indentation = this.indentAt(this.i);
      if (contentIndent === -1) {
        if (indentation <= parentIndent) break;
        contentIndent = indentation;
      }
      if (indentation < contentIndent) {
        if (explicit && indentation > parentIndent) {
          this.fail(`Block scalar text must be indented at least ${contentIndent - parentIndent} spaces.`, this.i + 1, indentation + 1);
        }
        break;
      }
      rawLines.push(raw.slice(contentIndent));
      this.i++;
    }

    if (contentIndent === -1) return '';
    const body = kind === '|' ? rawLines.join('\n') : foldBlockLines(rawLines);
    return chompBlock(body, chomp);
  }

  parseFlow(firstText, lineNo, column) {
    this.depth++;
    if (this.depth > MAX_DEPTH) this.fail('The YAML is nested too deeply.', lineNo, column);
    try {
      const starts = [{ at: 0, lineNo, column }];
      let buffer = firstText;
      let guard = 0;
      let state = flowBalance(buffer);
      while (state.depth > 0) {
        if (state.quote) {
          const quoteName = state.quote === '"' ? 'double' : 'single';
          this.fail(`Unclosed ${quoteName} quote inside this flow collection.`, lineNo, column);
        }
        if (this.i >= this.lines.length) {
          const opener = buffer.includes('{') ? '{' : '[';
          const closer = opener === '{' ? '}' : ']';
          this.fail(`Unclosed "${opener}". Close it with "${closer}".`, lineNo, column);
        }
        if (++guard > MAX_FLOW_LINES) this.fail('This flow collection is too long. Use normal indentation instead.', lineNo, column);
        starts.push({ at: buffer.length + 1, lineNo: this.i + 1, column: 1 });
        buffer += `\n${stripComment(this.lines[this.i])}`;
        this.i++;
        state = flowBalance(buffer);
      }

      const length = buffer.length;
      let pos = 0;

      const locate = (at) => {
        let hit = starts[0];
        for (const start of starts) {
          if (start.at <= at) hit = start;
          else break;
        }
        if (hit === starts[0]) return { line: hit.lineNo, column: hit.column + (at - hit.at) };
        return { line: hit.lineNo, column: 1 + (at - hit.at) };
      };

      const fail = (message, at = pos) => {
        const location = locate(Math.min(Math.max(at, 0), Math.max(0, length - 1)));
        this.fail(message, location.line, location.column);
      };

      const isWhitespace = (ch) => ch === ' ' || ch === '\t' || ch === '\n';
      const skip = () => {
        while (pos < length && isWhitespace(buffer[pos])) pos++;
      };

      const fold = (text) => text.replace(/[ \t]*\n\s*/g, ' ');

      const parseQuoted = (quote) => {
        const start = pos;
        pos++;
        let out = '';
        while (pos < length) {
          const ch = buffer[pos];
          if (quote === "'") {
            if (ch === "'") {
              if (buffer[pos + 1] === "'") {
                out += "'";
                pos += 2;
                continue;
              }
              pos++;
              return out;
            }
            out += ch;
            pos++;
            continue;
          }
          if (ch === '"') {
            pos++;
            return out;
          }
          if (ch === '\\') {
            pos++;
            const esc = buffer[pos];
            switch (esc) {
              case '0': out += '\0'; break;
              case 'a': out += '\x07'; break;
              case 'b': out += '\b'; break;
              case 't': out += '\t'; break;
              case 'n': out += '\n'; break;
              case 'v': out += '\v'; break;
              case 'f': out += '\f'; break;
              case 'r': out += '\r'; break;
              case 'e': out += '\x1b'; break;
              case ' ': out += ' '; break;
              case '"': out += '"'; break;
              case '/': out += '/'; break;
              case '\\': out += '\\'; break;
              case 'N': out += '\u0085'; break;
              case '_': out += '\u00a0'; break;
              case 'L': out += '\u2028'; break;
              case 'P': out += '\u2029'; break;
              case 'x': {
                const hex = buffer.slice(pos + 1, pos + 3);
                if (!/^[0-9a-fA-F]{2}$/.test(hex)) fail('Invalid \\x escape in this string.', pos - 1);
                out += String.fromCharCode(Number.parseInt(hex, 16));
                pos += 3;
                break;
              }
              case 'u': {
                const hex = buffer.slice(pos + 1, pos + 5);
                if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('Invalid \\u escape in this string. Use four hex digits.', pos - 1);
                out += String.fromCharCode(Number.parseInt(hex, 16));
                pos += 5;
                break;
              }
              case 'U': {
                const hex = buffer.slice(pos + 1, pos + 9);
                if (!/^[0-9a-fA-F]{8}$/.test(hex)) fail('Invalid \\U escape in this string. Use eight hex digits.', pos - 1);
                out += String.fromCodePoint(Number.parseInt(hex, 16));
                pos += 9;
                break;
              }
              default:
                fail(`Unknown escape "\\${esc}". Use \\n, \\t, \\" or \\uXXXX.`, pos - 1);
            }
            pos++;
            continue;
          }
          out += ch === '\n' ? ' ' : ch;
          pos++;
        }
        fail('Unclosed quote inside this flow collection.', start);
      };

      let parseValue;

      const parsePlain = (keyMode) => {
        const start = pos;
        while (pos < length) {
          const ch = buffer[pos];
          if (ch === ',' || ch === ']' || ch === '}') break;
          if (ch === ':') {
            if (keyMode) break;
            const next = buffer[pos + 1];
            if (next === undefined || isWhitespace(next) || next === ',' || next === ']' || next === '}') break;
          }
          if (ch === '#' && (pos === start || buffer[pos - 1] === ' ' || buffer[pos - 1] === '\t')) {
            const color = COLOR_TOKEN_RE.exec(buffer.slice(pos));
            if (color) {
              pos += color[0].length;
              continue;
            }
            const newline = buffer.indexOf('\n', pos);
            if (newline === -1) {
              pos = length;
              break;
            }
            pos = newline;
            continue;
          }
          pos++;
        }
        const raw = buffer.slice(start, pos).trim();
        if (raw === '') fail(keyMode ? 'Missing a key in this flow object.' : 'Missing a value in this flow collection.', start);
        return resolvePlain(fold(raw));
      };

      const parseArray = (depth) => {
        const start = pos;
        pos++;
        const result = [];
        skip();
        if (buffer[pos] === ']') {
          pos++;
          return result;
        }
        for (;;) {
          result.push(parseValue(false, depth + 1));
          skip();
          if (pos >= length) fail('Unclosed "[". Close it with "]".', start);
          const ch = buffer[pos];
          if (ch === ',') {
            pos++;
            skip();
            if (buffer[pos] === ']') {
              pos++;
              return result;
            }
            continue;
          }
          if (ch === ']') {
            pos++;
            return result;
          }
          fail('Expected a comma or "]" in this list.', pos);
        }
      };

      const parseObject = (depth) => {
        const start = pos;
        pos++;
        const result = {};
        skip();
        if (buffer[pos] === '}') {
          pos++;
          return result;
        }
        for (;;) {
          skip();
          const keyStart = pos;
          const key = parseValue(true, depth + 1);
          const keyText = typeof key === 'string' ? key : String(key);
          skip();
          if (buffer[pos] !== ':') fail('Expected ":" after this key in the flow object.', pos);
          pos++;
          const value = parseValue(false, depth + 1);
          if (Object.prototype.hasOwnProperty.call(result, keyText)) {
            fail(`Duplicate key "${keyText}" in this flow object.`, keyStart);
          }
          result[keyText] = value;
          skip();
          if (pos >= length) fail('Unclosed "{". Close it with "}".', start);
          const ch = buffer[pos];
          if (ch === ',') {
            pos++;
            skip();
            if (buffer[pos] === '}') {
              pos++;
              return result;
            }
            continue;
          }
          if (ch === '}') {
            pos++;
            return result;
          }
          fail('Expected a comma or "}" in this flow object.', pos);
        }
      };

      parseValue = (keyMode, depth) => {
        if (depth > MAX_DEPTH) fail('The flow collection is nested too deeply.');
        skip();
        if (pos >= length) fail(keyMode ? 'Missing a key in this flow object.' : 'Missing a value in this flow collection.');
        const ch = buffer[pos];
        if (keyMode && (ch === '[' || ch === '{')) fail('Keys in a flow object must be text.', pos);
        if (ch === '[') return parseArray(depth);
        if (ch === '{') return parseObject(depth);
        if (ch === '"' || ch === "'") return parseQuoted(ch);
        return parsePlain(keyMode);
      };

      const value = parseValue(false, 0);
      skip();
      if (pos < length) {
        const rest = buffer.slice(pos).trim();
        if (rest !== '') fail(`Unexpected text after the flow collection: "${truncate(rest, 24)}".`, pos);
      }
      return value;
    } finally {
      this.depth--;
    }
  }
}

function parseYamlInternal(source) {
  if (typeof source !== 'string') {
    throw new YamlError('YAML input must be text.', { line: 1, column: 1, snippet: '' });
  }
  return new Parser(source).parse();
}

export function parseYaml(source) {
  return parseYamlInternal(source).value;
}

// ---- Serializer ------------------------------------------------------------------------------

function looksNumeric(value) {
  return /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/.test(value);
}

function isPlainSafe(value) {
  if (value === '') return false;
  if (/^\s|\s$/.test(value)) return false;
  if (/[\x00-\x1f\x7f\u2028\u2029]/.test(value)) return false;
  if (/^[-?:,\[\]{}#&*!|>'"%@`]/.test(value)) return false;
  if (/^(?:---|\.\.\.)/.test(value)) return false;
  if (/^(?:true|false|null|yes|no|on|off)$/i.test(value)) return false;
  if (value === '~') return false;
  if (looksNumeric(value)) return false;
  if (value.includes(': ') || value.endsWith(':') || value.includes(' #') || value.endsWith('#')) return false;
  if (/[,\[\]{}]/.test(value)) return false;
  if (value.includes('\t')) return false;
  return true;
}

function quoteYamlString(value) {
  let out = '"';
  for (const ch of value) {
    const code = ch.codePointAt(0);
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\r') out += '\\r';
    else if (code < 0x20 || code === 0x7f || code === 0x2028 || code === 0x2029) {
      out += `\\u${code.toString(16).padStart(4, '0')}`;
    } else out += ch;
  }
  return `${out}"`;
}

function scalarText(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? String(Object.is(value, -0) ? 0 : value) : 'null';
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return quoteYamlString(Number.isNaN(value.getTime()) ? '' : value.toISOString());
  if (typeof value === 'string') return isPlainSafe(value) ? value : quoteYamlString(value);
  return quoteYamlString(String(value));
}

function quoteKey(key) {
  return /^[A-Za-z_][A-Za-z0-9_-]*$/.test(key) ? key : quoteYamlString(String(key));
}

// Multi-line strings are only emitted as block scalars when they round-trip exactly.
function analyzeBlock(value) {
  if (!value.includes('\n')) return null;
  if (value.startsWith('\n')) return null;
  if (value.includes('\r')) return null;
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) return null;

  let trailing = 0;
  let end = value.length;
  while (end > 0 && value[end - 1] === '\n') {
    trailing++;
    end--;
  }
  if (trailing > 1) return null;

  const body = value.slice(0, end);
  const lines = body.split('\n');
  const firstContent = lines.find((line) => line.trim() !== '');
  if (!firstContent) return null;
  if (firstContent.startsWith(' ') || firstContent.startsWith('\t')) return null;
  for (const line of lines) {
    if (line === '') continue;
    if (line.startsWith('\t')) return null;
    if (/[ \t]$/.test(line)) return null;
    if (line.trim() === '') return null;
  }
  return { header: trailing === 0 ? '|-' : '|', lines };
}

function blockBody(lines, indent) {
  return lines.map((line) => (line === '' ? '' : pad(indent) + line));
}

function emitEntry(key, value, indent, out) {
  const prefix = `${pad(indent)}${key}:`;
  if (typeof value === 'string') {
    const block = analyzeBlock(value);
    if (block) {
      out.push(`${prefix} ${block.header}`);
      out.push(...blockBody(block.lines, indent + 2));
      return;
    }
    out.push(`${prefix} ${scalarText(value)}`);
    return;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      out.push(`${prefix} []`);
      return;
    }
    out.push(prefix);
    emitArray(value, indent + 2, out);
    return;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined);
    if (keys.length === 0) {
      out.push(`${prefix} {}`);
      return;
    }
    out.push(prefix);
    emitObject(value, indent + 2, out);
    return;
  }
  out.push(`${prefix} ${scalarText(value)}`);
}

function emitObject(object, indent, out) {
  for (const [key, value] of Object.entries(object)) {
    if (value === undefined) continue;
    emitEntry(quoteKey(key), value, indent, out);
  }
}

function emitArray(array, indent, out) {
  for (const item of array) {
    if (Array.isArray(item)) {
      if (item.length === 0) {
        out.push(`${pad(indent)}- []`);
      } else {
        out.push(`${pad(indent)}-`);
        emitArray(item, indent + 2, out);
      }
      continue;
    }
    if (isPlainObject(item)) {
      const keys = Object.keys(item).filter((k) => item[k] !== undefined);
      if (keys.length === 0) {
        out.push(`${pad(indent)}- {}`);
        continue;
      }
      const nested = [];
      emitObject(item, indent + 2, nested);
      nested[0] = `${pad(indent)}- ${nested[0].slice(indent + 2)}`;
      out.push(...nested);
      continue;
    }
    if (typeof item === 'string') {
      const block = analyzeBlock(item);
      if (block) {
        out.push(`${pad(indent)}- ${block.header}`);
        out.push(...blockBody(block.lines, indent + 2));
        continue;
      }
    }
    out.push(`${pad(indent)}- ${scalarText(item)}`);
  }
}

export function stringifyYaml(value) {
  if (value === undefined) value = null;
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]\n';
    const out = [];
    emitArray(value, 0, out);
    return `${out.join('\n')}\n`;
  }
  if (isPlainObject(value)) {
    if (Object.keys(value).length === 0) return '{}\n';
    const out = [];
    emitObject(value, 0, out);
    return `${out.join('\n')}\n`;
  }
  const block = typeof value === 'string' ? analyzeBlock(value) : null;
  if (block) {
    const out = [];
    out.push(block.header);
    out.push(...blockBody(block.lines, 2));
    return `${out.join('\n')}\n`;
  }
  return `${scalarText(value)}\n`;
}

// ---- Payload to YAML -------------------------------------------------------------------------

function textValue(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString();
  return '';
}

function exportColor(value) {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'number' && Number.isFinite(value)) {
    const number = Math.trunc(value);
    if (number < 0 || number > 0xffffff) return '';
    return `#${number.toString(16).padStart(6, '0')}`;
  }
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  const hex = raw.replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(hex)) return `#${hex.split('').map((c) => c + c).join('')}`.toLowerCase();
  if (/^[0-9a-fA-F]{6}$/.test(hex)) return `#${hex}`.toLowerCase();
  if (/^[0-9a-fA-F]{8}$/.test(hex)) return `#${hex.slice(0, 6)}`.toLowerCase();
  return raw;
}

function exportImage(value) {
  if (!value) return '';
  if (typeof value === 'string') return value.trim();
  if (isPlainObject(value)) return textValue(value.url).trim();
  return '';
}

function exportAuthor(raw) {
  let name = '';
  let url = '';
  let icon = '';
  const author = raw.author;
  if (typeof author === 'string') name = author.trim();
  else if (isPlainObject(author)) {
    name = textValue(author.name).trim();
    url = textValue(author.url).trim();
    icon = textValue(author.icon ?? author.icon_url ?? author.iconUrl ?? author.iconURL).trim();
  }
  name = textValue(raw.author_name ?? raw.authorName).trim() || name;
  url = textValue(raw.author_url ?? raw.authorUrl).trim() || url;
  icon = textValue(raw.author_icon ?? raw.authorIcon).trim() || icon;
  if (!name && !url && !icon) return null;
  const out = {};
  if (name) out.name = name;
  if (url) out.url = url;
  if (icon) out.icon = icon;
  return out;
}

function exportFooter(raw) {
  let text = '';
  let icon = '';
  const footer = raw.footer;
  if (typeof footer === 'string') text = footer.trim();
  else if (isPlainObject(footer)) {
    text = textValue(footer.text).trim();
    icon = textValue(footer.icon ?? footer.icon_url ?? footer.iconUrl ?? footer.iconURL).trim();
  }
  text = textValue(raw.footer_text ?? raw.footerText).trim() || text;
  icon = textValue(raw.footer_icon ?? raw.footerIcon).trim() || icon;
  if (!text) return null;
  const out = { text };
  if (icon) out.icon = icon;
  return out;
}

function exportFields(values) {
  if (!Array.isArray(values)) return [];
  const fields = [];
  for (const item of values) {
    let name = '';
    let fieldValue = '';
    let inline = false;
    if (Array.isArray(item)) {
      name = textValue(item[0]);
      fieldValue = textValue(item[1]);
      inline = Boolean(item[2]);
    } else if (isPlainObject(item)) {
      name = textValue(item.name);
      fieldValue = textValue(item.value);
      inline = Boolean(item.inline);
    } else continue;
    if (!name && !fieldValue) continue;
    const out = { name, value: fieldValue };
    if (inline) out.inline = true;
    fields.push(out);
  }
  return fields;
}

function exportTimestamp(value) {
  if (value === true) return true;
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  return null;
}

function exportEmbed(raw) {
  if (!isPlainObject(raw)) return null;
  const out = {};
  const title = textValue(raw.title);
  if (title) out.title = title;
  const url = textValue(raw.url).trim();
  if (url) out.url = url;
  const description = textValue(raw.description);
  if (description) out.description = description;
  const color = exportColor(raw.color ?? raw.colour);
  if (color) out.color = color;
  const author = exportAuthor(raw);
  if (author) out.author = author;
  const thumbnail = exportImage(raw.thumbnail);
  if (thumbnail) out.thumbnail = thumbnail;
  const image = exportImage(raw.image);
  if (image) out.image = image;
  const fields = exportFields(raw.fields);
  if (fields.length) out.fields = fields;
  const footer = exportFooter(raw);
  if (footer) out.footer = footer;
  const timestamp = exportTimestamp(raw.timestamp);
  if (timestamp !== null) out.timestamp = timestamp;
  return Object.keys(out).length > 0 ? out : null;
}

function exportButton(raw) {
  if (!isPlainObject(raw)) return null;
  const label = textValue(raw.label ?? raw.text).trim();
  const emoji = textValue(raw.emoji).trim();
  if (!label && !emoji) return null;
  const style = textValue(raw.style ?? raw.type).trim().toLowerCase();
  const url = textValue(raw.url ?? raw.link).trim();
  const customId = textValue(raw.customId ?? raw.custom_id ?? raw.id).trim();
  const resolved = style || (url ? 'link' : 'secondary');
  const out = {};
  if (label) out.label = label;
  if (resolved !== 'link') out.style = resolved;
  if (resolved === 'link' && url) out.url = url;
  if (resolved !== 'link' && customId) out.id = customId;
  if (emoji) out.emoji = emoji;
  return out;
}

// Converts a normalized payload ({ content, embeds, buttons } or the legacy
// { content, embed, buttons } shape) into clean, standardized YAML.
export function payloadToYaml(payload) {
  const data = isPlainObject(payload) ? payload : {};
  const out = {};
  const content = textValue(data.content);
  if (content.trim() !== '') out.content = content;

  const rawEmbeds = Array.isArray(data.embeds) ? data.embeds : (data.embed ? [data.embed] : []);
  const embeds = rawEmbeds.map(exportEmbed).filter(Boolean);
  if (embeds.length > 0) out.embeds = embeds;

  const buttons = (Array.isArray(data.buttons) ? data.buttons : []).map(exportButton).filter(Boolean);
  if (buttons.length > 0) out.buttons = buttons;

  if (Object.keys(out).length === 0) return '';
  return stringifyYaml(out);
}

// ---- Validation -----------------------------------------------------------------------------

const STYLE_ALIASES = {
  link: 'link',
  url: 'link',
  primary: 'primary',
  blurple: 'primary',
  blue: 'primary',
  secondary: 'secondary',
  grey: 'secondary',
  gray: 'secondary',
  success: 'success',
  green: 'success',
  danger: 'danger',
  red: 'danger',
};

const STYLE_BY_NUMBER = { 1: 'primary', 2: 'secondary', 3: 'success', 4: 'danger', 5: 'link' };

class EmbedValidator {
  constructor(source, locations) {
    this.lines = source.split('\n');
    this.locations = locations;
    this.warnings = [];
  }

  locate(path) {
    let key = path || '';
    for (;;) {
      const hit = this.locations.get(key);
      if (hit) return hit;
      if (!key) break;
      const cut = key.lastIndexOf('.');
      key = cut === -1 ? '' : key.slice(0, cut);
    }
    return this.locations.get('') ?? { line: 1, column: 1 };
  }

  fail(message, path) {
    const location = this.locate(path);
    const line = this.lines[location.line - 1] ?? '';
    throw new YamlError(message, {
      line: location.line,
      column: location.column,
      snippet: truncate(line, 160),
    });
  }

  warn(message) {
    this.warnings.push(message);
  }

  text(value, path, { label, max, required = false }) {
    if (value === undefined || value === null) {
      if (required) this.fail(`${label} can't be empty.`, path);
      return '';
    }
    let text;
    if (typeof value === 'string') text = value;
    else if (typeof value === 'number' || typeof value === 'boolean') text = String(value);
    else this.fail(`${label} must be text.`, path);
    if (required && text.trim() === '') this.fail(`${label} can't be empty.`, path);
    if (max !== undefined && text.length > max) {
      this.fail(`${label} must be ${max} characters or fewer (it has ${text.length}).`, path);
    }
    return text;
  }

  url(value, path, { label, required = false }) {
    if (value === undefined || value === null) {
      if (required) this.fail(`${label} must be a link starting with http:// or https://.`, path);
      return '';
    }
    if (typeof value !== 'string') this.fail(`${label} must be a link starting with http:// or https://.`, path);
    const url = value.trim();
    if (url === '') {
      if (required) this.fail(`${label} must be a link starting with http:// or https://.`, path);
      return '';
    }
    if (url.length > 2048 || /[\s<>"]/.test(url)) {
      this.fail(`${label} must be a valid link starting with http:// or https://.`, path);
    }
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      this.fail(`${label} must be a valid link starting with http:// or https://.`, path);
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
      this.fail(`${label} must start with http:// or https://.`, path);
    }
    return url;
  }

  color(value, path) {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value === 'number') {
      if (!Number.isInteger(value) || value < 0 || value > 0xffffff) {
        this.fail('Color must be a hex value like #8fd14f.', path);
      }
      return `#${value.toString(16).padStart(6, '0')}`;
    }
    if (typeof value !== 'string') this.fail('Color must be a hex value like #8fd14f.', path);
    let hex = value.trim().replace(/^#/, '');
    if (/^[0-9a-fA-F]{3}$/.test(hex)) {
      hex = hex.split('').map((c) => c + c).join('');
    } else if (/^[0-9a-fA-F]{8}$/.test(hex)) {
      this.warn('Color alpha is not supported by Discord, so it was ignored.');
      hex = hex.slice(0, 6);
    } else if (!/^[0-9a-fA-F]{6}$/.test(hex)) {
      this.fail('Color must be a hex value like #8fd14f.', path);
    }
    return `#${hex.toLowerCase()}`;
  }
}

function readInline(validator, value, path, index) {
  if (value === undefined || value === null) return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (['true', 'yes', 'on', '1'].includes(text)) return true;
    if (['false', 'no', 'off', '0', ''].includes(text)) return false;
  }
  validator.fail(`Field ${index + 1} inline must be true or false.`, path);
}

function readImage(validator, value, path, label) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return validator.url(value, path, { label });
  if (isPlainObject(value)) {
    const entry = firstDefined(value, ['url', 'link']);
    if (!entry) validator.fail(`${label} needs a url.`, path);
    return validator.url(entry.value, joinPath(path, entry.key), { label });
  }
  validator.fail(`${label} must be a link starting with http:// or https://.`, path);
}

function readAuthor(validator, raw, path) {
  let name = '';
  let url = '';
  let icon = '';
  const author = raw.author;
  if (author !== undefined && author !== null) {
    if (typeof author === 'string' || typeof author === 'number') {
      name = validator.text(author, joinPath(path, 'author'), { label: 'Author name', max: 256 });
    } else if (isPlainObject(author)) {
      const nameEntry = firstDefined(author, ['name', 'text']);
      if (nameEntry) name = validator.text(nameEntry.value, joinPath(path, `author.${nameEntry.key}`), { label: 'Author name', max: 256 });
      const urlEntry = firstDefined(author, ['url', 'link']);
      if (urlEntry) url = validator.url(urlEntry.value, joinPath(path, `author.${urlEntry.key}`), { label: 'Author link' });
      const iconEntry = firstDefined(author, ['icon', 'icon_url', 'iconUrl', 'iconURL']);
      if (iconEntry) icon = validator.url(iconEntry.value, joinPath(path, `author.${iconEntry.key}`), { label: 'Author icon' });
      warnUnknownKeys(validator, author, ['name', 'text', 'url', 'link', 'icon', 'icon_url', 'iconUrl', 'iconURL'], 'The author');
    } else {
      validator.fail('author must be text or a mapping with name, url and icon.', joinPath(path, 'author'));
    }
  }
  const flatName = firstDefined(raw, ['author_name', 'authorName']);
  if (flatName) name = validator.text(flatName.value, joinPath(path, flatName.key), { label: 'Author name', max: 256 });
  const flatUrl = firstDefined(raw, ['author_url', 'authorUrl']);
  if (flatUrl) url = validator.url(flatUrl.value, joinPath(path, flatUrl.key), { label: 'Author link' });
  const flatIcon = firstDefined(raw, ['author_icon', 'authorIcon']);
  if (flatIcon) icon = validator.url(flatIcon.value, joinPath(path, flatIcon.key), { label: 'Author icon' });
  return { name, url, icon };
}

function readFooter(validator, raw, path) {
  let text = '';
  let icon = '';
  const footer = raw.footer;
  if (footer !== undefined && footer !== null) {
    if (typeof footer === 'string' || typeof footer === 'number') {
      text = validator.text(footer, joinPath(path, 'footer'), { label: 'Footer text', max: 2048 });
    } else if (isPlainObject(footer)) {
      const textEntry = firstDefined(footer, ['text', 'name']);
      if (textEntry) text = validator.text(textEntry.value, joinPath(path, `footer.${textEntry.key}`), { label: 'Footer text', max: 2048 });
      const iconEntry = firstDefined(footer, ['icon', 'icon_url', 'iconUrl', 'iconURL']);
      if (iconEntry) icon = validator.url(iconEntry.value, joinPath(path, `footer.${iconEntry.key}`), { label: 'Footer icon' });
      warnUnknownKeys(validator, footer, ['text', 'name', 'icon', 'icon_url', 'iconUrl', 'iconURL'], 'The footer');
    } else {
      validator.fail('footer must be text or a mapping with text and icon.', joinPath(path, 'footer'));
    }
  }
  const flatText = firstDefined(raw, ['footer_text', 'footerText']);
  if (flatText) text = validator.text(flatText.value, joinPath(path, flatText.key), { label: 'Footer text', max: 2048 });
  const flatIcon = firstDefined(raw, ['footer_icon', 'footerIcon']);
  if (flatIcon) icon = validator.url(flatIcon.value, joinPath(path, flatIcon.key), { label: 'Footer icon' });
  return { text, icon };
}

function readFields(validator, rawValue, path) {
  if (rawValue === undefined || rawValue === null) return [];
  if (!Array.isArray(rawValue)) validator.fail('fields must be a list of name/value pairs.', path);
  if (rawValue.length > MAX_FIELDS) {
    validator.fail(`An embed can have at most ${MAX_FIELDS} fields (this one has ${rawValue.length}).`, joinPath(path, String(MAX_FIELDS)));
  }
  return rawValue.map((item, index) => {
    const itemPath = joinPath(path, String(index));
    let name = '';
    let value = '';
    let inline = false;
    if (Array.isArray(item)) {
      name = validator.text(item[0], joinPath(itemPath, '0'), { label: `Field ${index + 1} name`, max: 256, required: true });
      value = validator.text(item[1], joinPath(itemPath, '1'), { label: `Field ${index + 1} value`, max: 1024, required: true });
      if (item[2] !== undefined) inline = readInline(validator, item[2], joinPath(itemPath, '2'), index);
    } else if (isPlainObject(item)) {
      name = validator.text(item.name, joinPath(itemPath, 'name'), { label: `Field ${index + 1} name`, max: 256, required: true });
      value = validator.text(item.value, joinPath(itemPath, 'value'), { label: `Field ${index + 1} value`, max: 1024, required: true });
      inline = readInline(validator, item.inline, joinPath(itemPath, 'inline'), index);
      warnUnknownKeys(validator, item, ['name', 'value', 'inline'], `Field ${index + 1}`);
    } else {
      validator.fail(`Field ${index + 1} must be a mapping with name, value and inline.`, itemPath);
    }
    return { name, value, inline };
  });
}

function readTimestamp(validator, value, path) {
  if (value === undefined || value === null || value === false || value === '') return false;
  if (value === true) return true;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value < 1e12 ? value * 1000 : value);
    if (Number.isNaN(date.getTime())) validator.fail('timestamp must be true or a date like 2026-01-01T00:00:00Z.', path);
    return date.toISOString();
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (/^(?:now|true)$/i.test(text)) return true;
    if (Number.isNaN(Date.parse(text))) validator.fail('timestamp must be true or a date like 2026-01-01T00:00:00Z.', path);
    return text;
  }
  validator.fail('timestamp must be true or a date like 2026-01-01T00:00:00Z.', path);
}

function normalizeEmbed(validator, raw, path, label) {
  if (raw === undefined || raw === null) {
    validator.fail(`${label} is empty. Add a title, description or fields.`, path);
  }
  if (!isPlainObject(raw)) {
    validator.fail(`${label} must be a mapping with keys like title and description.`, path);
  }
  warnUnknownKeys(validator, raw, EMBED_KEYS, label);

  const title = validator.text(raw.title, joinPath(path, 'title'), { label: `${label} title`, max: 256 });
  const titleUrl = firstDefined(raw, ['title_url', 'titleUrl']);
  const url = validator.url(
    titleUrl ? titleUrl.value : raw.url,
    joinPath(path, titleUrl ? titleUrl.key : 'url'),
    { label: `${label} title link` },
  );
  const description = validator.text(firstDefined(raw, ['description', 'desc'])?.value, joinPath(path, 'description'), {
    label: `${label} description`,
    max: 4096,
  });
  const colorValue = firstDefined(raw, ['color', 'colour']);
  const color = validator.color(colorValue?.value, joinPath(path, colorValue?.key ?? 'color'));
  const author = readAuthor(validator, raw, path);
  const thumbnailEntry = firstDefined(raw, ['thumbnail', 'thumbnail_url', 'thumbnailUrl']);
  const thumbnail = readImage(
    validator,
    thumbnailEntry?.value,
    joinPath(path, thumbnailEntry?.key ?? 'thumbnail'),
    `${label} thumbnail`,
  );
  const imageEntry = firstDefined(raw, ['image', 'image_url', 'imageUrl']);
  const image = readImage(
    validator,
    imageEntry?.value,
    joinPath(path, imageEntry?.key ?? 'image'),
    `${label} image`,
  );
  const fields = readFields(validator, raw.fields, joinPath(path, 'fields'));
  const footer = readFooter(validator, raw, path);
  const timestamp = readTimestamp(validator, raw.timestamp, joinPath(path, 'timestamp'));

  if (url && title.trim() === '') {
    validator.warn(`${label} has a url but no title, so Discord ignores the link.`);
  }

  const hasVisual = Boolean(
    title.trim() ||
    description.trim() ||
    fields.length > 0 ||
    image ||
    thumbnail ||
    author.name.trim() ||
    footer.text.trim(),
  );
  if (!hasVisual) {
    validator.fail(`${label} is empty. Add a title, description, field or image.`, path);
  }

  return { title, url, description, color, author, thumbnail, image, fields, footer, timestamp };
}

function readButtons(validator, rawValue, path) {
  if (rawValue === undefined || rawValue === null) return [];
  if (!Array.isArray(rawValue)) validator.fail('buttons must be a list. Start each button with "- ".', path);
  if (rawValue.length > MAX_BUTTONS) {
    validator.fail(`A message can have at most ${MAX_BUTTONS} buttons (one row).`, joinPath(path, String(MAX_BUTTONS)));
  }

  return rawValue.map((item, index) => {
    const number = index + 1;
    const itemPath = joinPath(path, String(index));
    if (!isPlainObject(item)) {
      validator.fail(`Button ${number} must be a mapping with label, style and url.`, itemPath);
    }
    warnUnknownKeys(validator, item, BUTTON_KEYS, `Button ${number}`);

    const styleEntry = firstDefined(item, ['style', 'type']);
    let style = '';
    if (styleEntry) {
      const rawStyle = styleEntry.value;
      if (typeof rawStyle === 'string') {
        style = STYLE_ALIASES[rawStyle.trim().toLowerCase()] ?? '';
        if (!style) {
          validator.fail(`Button ${number} style must be link, primary, secondary, success or danger.`, joinPath(itemPath, styleEntry.key));
        }
      } else if (typeof rawStyle === 'number' && STYLE_BY_NUMBER[rawStyle]) {
        style = STYLE_BY_NUMBER[rawStyle];
      } else {
        validator.fail(`Button ${number} style must be link, primary, secondary, success or danger.`, joinPath(itemPath, styleEntry.key));
      }
    }

    const urlEntry = firstDefined(item, ['url', 'link']);
    const url = validator.url(urlEntry?.value, joinPath(itemPath, urlEntry?.key ?? 'url'), {
      label: `Button ${number} url`,
    });
    const idEntry = firstDefined(item, ['id', 'custom_id', 'customId']);
    const customId = validator.text(idEntry?.value, joinPath(itemPath, idEntry?.key ?? 'id'), {
      label: `Button ${number} id`,
      max: 100,
    });
    if (customId && /\s/.test(customId)) {
      validator.warn(`Button ${number} id has spaces; Discord may reject it.`);
    }

    const label = validator.text(firstDefined(item, ['label', 'text'])?.value, joinPath(itemPath, 'label'), {
      label: `Button ${number} label`,
      max: 80,
    });
    const emoji = validator.text(item.emoji, joinPath(itemPath, 'emoji'), {
      label: `Button ${number} emoji`,
      max: 64,
    }).trim();
    if (emoji.length > 8 && !/^<a?:[A-Za-z0-9_]+:\d{15,25}>$/.test(emoji)) {
      validator.warn(`Button ${number} emoji looks too long; Discord may ignore it.`);
    }

    if (!style) style = url ? 'link' : (customId ? 'secondary' : 'link');
    if (style !== 'link') {
      if (!customId) {
        if (url) {
          validator.warn(`Button ${number} has style "${style}" but no id, so it was sent as a link button.`);
          style = 'link';
        } else {
          validator.fail(`Button ${number} needs a url for a link button or an id for an interactive button.`, itemPath);
        }
      } else if (url) {
        validator.warn(`Button ${number}: interactive buttons cannot open links, so the url was ignored.`);
      }
    }
    if (style === 'link' && !url) {
      validator.fail(`Button ${number} needs a url starting with http:// or https://.`, itemPath);
    }
    if (!label.trim() && !emoji) {
      validator.fail(`Button ${number} needs a label or an emoji.`, itemPath);
    }

    return {
      label,
      style,
      url: style === 'link' ? url : '',
      customId: style === 'link' ? '' : customId,
      emoji,
    };
  });
}

function stripCodeFence(text) {
  const trimmed = text.trim();
  const fenced = /^(?:```|~~~)[ \t]*(?:ya?ml)?[ \t]*\r?\n([\s\S]*?)\r?\n?[ \t]*(?:```|~~~)[ \t]*$/.exec(trimmed);
  if (fenced) return fenced[1];
  if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
    const firstBreak = trimmed.indexOf('\n');
    if (firstBreak !== -1) {
      return trimmed
        .slice(firstBreak + 1)
        .replace(/\r?\n?[ \t]*(?:```|~~~)[ \t]*$/, '');
    }
  }
  return text;
}

export function yamlToPayload(yamlText) {
  const rawText = typeof yamlText === 'string' ? yamlText : String(yamlText ?? '');
  const source = stripCodeFence(rawText);
  const parsed = parseYamlInternal(source);
  const value = parsed.value;
  let locations = parsed.locations;
  const validator = new EmbedValidator(source, locations);

  let root = value;
  if (root === null || root === undefined || (typeof root === 'string' && root.trim() === '')) {
    validator.fail('The YAML is empty. Add a message or at least one embed.', '');
  }
  if (Array.isArray(root)) {
    root = { embeds: root };
    validator.warn('The YAML is a list, so it was read as the embed list.');
    for (const [key, location] of parsed.locations) {
      if (/^\d/.test(key)) locations.set(`embeds.${key}`, location);
    }
  } else if (!isPlainObject(root)) {
    validator.fail('The YAML must be a mapping with keys like content, embed or embeds.', '');
  }

  const hasEmbeds = root.embeds !== undefined && root.embeds !== null;
  const hasEmbed = root.embed !== undefined && root.embed !== null;
  const bareKeys = EMBED_KEYS.filter((key) => root[key] !== undefined && root[key] !== null);

  const content = validator.text(root.content, 'content', { label: 'Message content', max: 2000 });

  const rawEmbeds = [];
  if (hasEmbeds) {
    if (!Array.isArray(root.embeds)) {
      validator.fail('embeds must be a list. Start each embed with "- ".', 'embeds');
    }
    root.embeds.forEach((item, index) => {
      rawEmbeds.push({ raw: item, path: `embeds.${index}`, label: `Embed ${index + 1}` });
    });
    if (hasEmbed) {
      validator.warn('"embed" was also set, so it was added as an extra embed after "embeds".');
      rawEmbeds.push({ raw: root.embed, path: 'embed', label: `Embed ${rawEmbeds.length + 1}` });
    }
    if (bareKeys.length > 0) {
      for (const key of bareKeys) {
        validator.warn(`Top-level "${key}" was ignored because "embeds" is used. Put it inside an embed.`);
      }
    }
  } else if (hasEmbed) {
    if (Array.isArray(root.embed)) {
      validator.warn('"embed" was a list, so it was read as "embeds".');
      root.embed.forEach((item, index) => {
        rawEmbeds.push({ raw: item, path: `embed.${index}`, label: `Embed ${index + 1}` });
      });
    } else {
      rawEmbeds.push({ raw: root.embed, path: 'embed', label: 'Embed 1' });
    }
    if (bareKeys.length > 0) {
      for (const key of bareKeys) {
        validator.warn(`Top-level "${key}" was ignored because "embed" is used. Put it inside the embed.`);
      }
    }
  } else if (bareKeys.length > 0) {
    rawEmbeds.push({ raw: root, path: '', label: 'Embed 1' });
  }

  if (rawEmbeds.length > MAX_EMBEDS) {
    validator.fail(`A message can have at most ${MAX_EMBEDS} embeds (this one has ${rawEmbeds.length}).`, rawEmbeds[MAX_EMBEDS].path);
  }

  for (const key of Object.keys(root)) {
    if (!TOP_LEVEL_KEYS.includes(key)) validator.warn(`Unknown top-level key "${key}" was ignored.`);
  }

  const embeds = rawEmbeds.map((entry) => normalizeEmbed(validator, entry.raw, entry.path, entry.label));
  const buttons = readButtons(validator, root.buttons, 'buttons');

  let totalChars = 0;
  for (const embed of embeds) {
    totalChars += embed.title.length + embed.description.length + embed.author.name.length + embed.footer.text.length;
    for (const field of embed.fields) totalChars += field.name.length + field.value.length;
  }
  if (totalChars > MAX_EMBED_CHARS) {
    validator.fail(
      `The embeds have ${totalChars} characters in total, but Discord allows ${MAX_EMBED_CHARS}. Shorten the text.`,
      rawEmbeds.length > 0 ? rawEmbeds[0].path : 'embeds',
    );
  }

  if (content.trim() === '' && embeds.length === 0 && buttons.length === 0) {
    validator.fail('Add message content, an embed or a button to the YAML.', '');
  }

  return {
    payload: { content, embeds, buttons },
    warnings: validator.warnings,
  };
}

export function validateYamlEmbed(yamlText) {
  try {
    const { payload, warnings } = yamlToPayload(yamlText);
    return { ok: true, payload, errors: [], warnings };
  } catch (error) {
    const yamlError = error instanceof YamlError
      ? error
      : new YamlError(error instanceof Error ? error.message : 'The YAML could not be read.', { line: 1, column: 1, snippet: '' });
    return {
      ok: false,
      payload: null,
      errors: [{ line: yamlError.line, column: yamlError.column, message: yamlError.message }],
      warnings: [],
    };
  }
}

// ---- Syntax highlighting --------------------------------------------------------------------

// Splits one line into tokens for CSP-safe highlighting. The token texts always add up to the
// original line character for character.
export function tokenizeYamlLine(line) {
  const source = typeof line === 'string' ? line : String(line ?? '');
  const tokens = [];
  if (source === '') return tokens;
  let index = 0;

  const push = (type, end) => {
    if (end <= index) return;
    tokens.push({ type, text: source.slice(index, end) });
    index = end;
  };

  let leading = 0;
  while (leading < source.length && (source[leading] === ' ' || source[leading] === '\t')) leading++;
  push('plain', leading);
  if (index >= source.length) return tokens;

  if (source[index] === '#') {
    push('comment', source.length);
    return tokens;
  }

  if (source[index] === '-' && (index + 1 === source.length || source[index + 1] === ' ' || source[index + 1] === '\t')) {
    push('dash', index + 1);
  }

  let spaces = index;
  while (spaces < source.length && (source[spaces] === ' ' || source[spaces] === '\t')) spaces++;
  push('plain', spaces);

  const rest = source.slice(index);
  const separator = findSeparator(rest);
  if (separator > 0) {
    const colon = index + separator;
    let keyEnd = colon;
    while (keyEnd > index && (source[keyEnd - 1] === ' ' || source[keyEnd - 1] === '\t')) keyEnd--;
    if (keyEnd > index) {
      push('key', keyEnd);
      push('plain', colon);
    }
    push('colon', colon + 1);
  }

  while (index < source.length) {
    const ch = source[index];

    if (ch === ' ' || ch === '\t') {
      let end = index;
      while (end < source.length && (source[end] === ' ' || source[end] === '\t')) end++;
      push('plain', end);
      continue;
    }

    if (ch === '#') {
      const previous = index === 0 ? '' : source[index - 1];
      if (index === 0 || previous === ' ' || previous === '\t') {
        const color = COLOR_TOKEN_RE.exec(source.slice(index));
        if (color) {
          push('color', index + color[0].length);
          continue;
        }
        push('comment', source.length);
        return tokens;
      }
      push('plain', index + 1);
      continue;
    }

    if (ch === '"' || ch === "'") {
      let end = index + 1;
      if (ch === '"') {
        while (end < source.length) {
          if (source[end] === '\\') {
            end += 2;
            continue;
          }
          if (source[end] === '"') {
            end++;
            break;
          }
          end++;
        }
      } else {
        while (end < source.length) {
          if (source[end] === "'") {
            if (source[end + 1] === "'") {
              end += 2;
              continue;
            }
            end++;
            break;
          }
          end++;
        }
      }
      push('string', Math.min(end, source.length));
      continue;
    }

    if (ch === '[' || ch === ']' || ch === '{' || ch === '}' || ch === ',') {
      push('punct', index + 1);
      continue;
    }

    if (ch === ':') {
      push('colon', index + 1);
      continue;
    }

    if (ch === '-' && (index + 1 === source.length || source[index + 1] === ' ' || source[index + 1] === '\t')) {
      push('dash', index + 1);
      continue;
    }

    const number = /^[-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?(?=$|[\s,\]}#])/.exec(source.slice(index));
    if (number) {
      push('number', index + number[0].length);
      continue;
    }

    const boolean = /^(?:true|false)(?=$|[\s,\]}#])/i.exec(source.slice(index));
    if (boolean) {
      push('boolean', index + boolean[0].length);
      continue;
    }

    const nullish = /^(?:null|~)(?=$|[\s,\]}#])/i.exec(source.slice(index));
    if (nullish) {
      push('null', index + nullish[0].length);
      continue;
    }

    let end = index;
    while (end < source.length) {
      const current = source[end];
      if (current === ' ' || current === '\t' || current === '[' || current === ']' || current === '{' || current === '}' || current === ',') break;
      if (current === '#' && (end === 0 || source[end - 1] === ' ' || source[end - 1] === '\t')) break;
      end++;
    }
    if (end === index) end = index + 1;
    push('plain', end);
  }

  return tokens;
}

// ---- Editor completions ---------------------------------------------------------------------

function completion(key, type, detail, insert = null) {
  return Object.freeze({
    key,
    label: key,
    type,
    detail,
    ...(insert ? { insert } : {}),
    toString() {
      return key;
    },
  });
}

export const YAML_COMPLETIONS = Object.freeze({
  topLevel: Object.freeze([
    completion('content', 'string', 'Message text above the embeds (max 2000 characters).', 'content: "Hello!"'),
    completion('embed', 'mapping', 'One embed. Use embeds to send more than one.', 'embed:\n  title: "Welcome"\n  description: "Hello!"'),
    completion('embeds', 'list', 'Up to 10 embeds.', 'embeds:\n  - title: "Welcome"\n    description: "Hello!"'),
    completion('buttons', 'list', 'Up to 5 buttons in one row.', 'buttons:\n  - label: "Visit website"\n    style: link\n    url: "https://example.com"'),
  ]),
  embedKeys: Object.freeze([
    completion('title', 'string', 'Bold title at the top (max 256 characters).'),
    completion('url', 'url', 'Link for the title, http or https.'),
    completion('description', 'multiline', 'Main text, Discord markdown works (max 4096 characters).', 'description: |\n  First line\n  Second line'),
    completion('color', 'color', 'Hex color like "#8fd14f".'),
    completion('author', 'mapping', 'Author line: name, url and icon.', 'author:\n  name: "Server team"\n  url: "https://example.com"\n  icon: "https://cdn.discordapp.com/..."'),
    completion('thumbnail', 'url', 'Small image in the top right.'),
    completion('image', 'url', 'Large image under the text.'),
    completion('fields', 'list', 'Up to 25 name/value pairs.', 'fields:\n  - name: "Field name"\n    value: "Field value"\n    inline: true'),
    completion('footer', 'mapping', 'Footer text and optional icon.', 'footer:\n  text: "Footer text"'),
    completion('timestamp', 'boolean|date', 'true for the current time, or an ISO date string.'),
  ]),
  authorKeys: Object.freeze([
    completion('name', 'string', 'Author name (max 256 characters).'),
    completion('url', 'url', 'Author link, http or https.'),
    completion('icon', 'url', 'Small author icon, http or https.'),
  ]),
  footerKeys: Object.freeze([
    completion('text', 'string', 'Footer text (max 2048 characters).'),
    completion('icon', 'url', 'Small footer icon, http or https.'),
  ]),
  fieldKeys: Object.freeze([
    completion('name', 'string', 'Field name (max 256 characters).'),
    completion('value', 'string', 'Field value (max 1024 characters).'),
    completion('inline', 'boolean', 'Show the field next to the previous field.'),
  ]),
  buttonKeys: Object.freeze([
    completion('label', 'string', 'Button text (max 80 characters).'),
    completion('style', 'style', 'link, primary, secondary, success or danger.'),
    completion('url', 'url', 'Link to open. Required for style: link.'),
    completion('emoji', 'string', 'Emoji shown before the label.'),
    completion('id', 'string', 'Id for interactive buttons (max 100 characters).'),
  ]),
  buttonStyles: Object.freeze([
    Object.freeze({ value: 'link', detail: 'Opens a URL in the browser. Needs url.' }),
    Object.freeze({ value: 'primary', detail: 'Blue interactive button. Needs id.' }),
    Object.freeze({ value: 'secondary', detail: 'Grey interactive button. Needs id.' }),
    Object.freeze({ value: 'success', detail: 'Green interactive button. Needs id.' }),
    Object.freeze({ value: 'danger', detail: 'Red interactive button. Needs id.' }),
  ]),
});

// ---- AI prompt ------------------------------------------------------------------------------

export const AI_EMBED_PROMPT = `You write Discord embed YAML for the Melon bot dashboard.

Return ONLY one fenced YAML code block. Do not add explanations before or after it.

\`\`\`yaml
content: "Optional message text above the embeds (max 2000 characters)."

embeds:
  - title: "Welcome to the server"
    url: "https://example.com"
    description: |
      Multi-line **Discord markdown** is supported.
      Use **bold**, *italic*, __underline__, ~~strike~~, \`code\` and [links](https://example.com).
      Mention syntax like <@123456789012345678> and <#123456789012345678> shows as text inside embeds.
    color: "#8fd14f"
    author:
      name: "Server Team"
      url: "https://example.com"
      icon: "https://cdn.discordapp.com/embed/avatars/0.png"
    thumbnail: "https://cdn.discordapp.com/embed/avatars/1.png"
    image: "https://cdn.discordapp.com/embed/avatars/2.png"
    fields:
      - name: "Field name"
        value: "Field value"
        inline: true
    footer:
      text: "Footer text"
      icon: "https://cdn.discordapp.com/embed/avatars/3.png"
    timestamp: true

buttons:
  - label: "Visit website"
    style: link
    url: "https://example.com"
    emoji: "🌐"
\`\`\`

Format rules:
- Two-space indentation with spaces only. Never use tabs.
- Keys and text values go on one line as "key: value". Quote text with double quotes when it contains ": ", " #", or starts with a special character.
- Use description: | or > for multi-line text. Keep every line of the block indented two spaces further than description.
- Colors are hex strings like "#8fd14f". Hex colors may be unquoted.
- Lists use "- " items. An embed can be written as "- title: ..." with the rest of its keys indented two spaces.
- Optional shortcuts: a single "embed:" key instead of "embeds:", and flat keys author_name, author_icon, footer_text, footer_icon.

Message limits (Discord rejects the message if you pass them):
- At most 10 embeds, at most 25 fields per embed, at most 5 buttons in total.
- content: 2000 characters. title: 256. description: 4096. field name: 256. field value: 1024.
- author name: 256. footer text: 2048. button label: 80.
- All embed text together: 6000 characters.
- All links must start with http:// or https://.
- timestamp: true shows the current time, or use an ISO date string like "2026-01-01T00:00:00Z".

Button styles: link (needs url), or primary, secondary, success, danger (need an id). The emoji is optional.

If the user did not ask for embeds, return a short content message anyway. Return only the YAML block.`;
