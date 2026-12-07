// Safe template expressions: placeholders, pipe filters, conditionals and bounded loops.
//
// This file is deliberately dependency-free and has no imports at all, so the dashboard can load the
// very same file in the browser and the bot can use it in Node. Because of that it must never import
// a Node built-in or a package, and it must never use eval or new Function. Source is parsed by hand
// into a small tree, every lookup reads own properties only (so __proto__, constructor and prototype
// are unreachable), and rendering is bounded: at most 50 loop iterations, at most 5 nested blocks and
// at most 8000 characters of output, so a template can never be used to stall a process.
//
// Syntax
//   {user.name}                          a variable, dotted for nested values
//   {user.name|upper|truncate:12}        pipes, applied left to right
//   {if count > 5}many{else}few{/if}     a conditional (nestable)
//   {each items as item}{item}{/each}    a loop over an array (nestable, capped)
//   {{ and }}                            a literal brace

export class TemplateError extends Error {
  constructor(message, offset = 0) {
    super(message);
    this.name = 'TemplateError';
    this.offset = offset;
  }
}

export const SUPPORTED_FILTERS = Object.freeze([
  'upper',
  'lower',
  'title',
  'trim',
  'truncate',
  'default',
  'number',
  'plural',
  'escape',
  'len',
  'join',
]);

export const TEMPLATE_LIMITS = Object.freeze({
  maxOutput: 8000,
  maxIterations: 50,
  maxDepth: 5,
  maxSource: 20000,
});

const MAX = TEMPLATE_LIMITS;
const FILTER_SET = new Set(SUPPORTED_FILTERS);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const PATH_RE = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*$/;
const NUMBER_RE = /^-?\d+(?:\.\d+)?$/;
const EACH_RE = /^each\s+(\S+)\s+as\s+([^\s,]+)(?:\s*,\s*([^\s,]+))?$/;
const COMPARE_OPS = new Set(['==', '!=', '>', '>=', '<', '<=', 'contains']);

const isObject = (value) => value !== null && typeof value === 'object';
const isPlainName = (name) => NAME_RE.test(name) && !FORBIDDEN_KEYS.has(name);
const isVarPath = (path) =>
  PATH_RE.test(path) && path.split('.').every((segment) => !FORBIDDEN_KEYS.has(segment));

// ---- Small text helpers ------------------------------------------------------------------------

function asText(value) {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  return stringify(value);
}

function stringify(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (Array.isArray(value)) return value.map(stringify).join(', ');
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString();
  return '';
}

function truthy(value) {
  if (value === undefined || value === null || value === false || value === '') return false;
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value);
  if (Array.isArray(value)) return value.length > 0;
  if (value instanceof Map || value instanceof Set) return value.size > 0;
  return true;
}

// Splits on `separator` but never inside a quoted string, so `join:' | '` stays one argument.
function splitQuoted(text, separator) {
  const parts = [];
  let current = '';
  let quote = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      current += char;
      if (char === '\\' && index + 1 < text.length) {
        current += text[index + 1];
        index += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === separator) {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts;
}

function parseFilterArg(raw) {
  const text = raw.trim();
  if (text === '') return '';
  if ((text.startsWith("'") && text.endsWith("'") && text.length >= 2)
    || (text.startsWith('"') && text.endsWith('"') && text.length >= 2)) {
    let value = '';
    for (let index = 1; index < text.length - 1; index += 1) {
      const char = text[index];
      if (char === '\\' && index + 1 < text.length - 1) {
        value += text[index + 1];
        index += 1;
        continue;
      }
      value += char;
    }
    return value;
  }
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text === 'null') return null;
  if (NUMBER_RE.test(text)) return Number(text);
  return text;
}

// ---- Parsing: tags -----------------------------------------------------------------------------

function parseFilter(raw, offset, errors) {
  const pieces = splitQuoted(raw, ':');
  const name = pieces[0].trim().toLowerCase();
  if (!FILTER_SET.has(name)) {
    errors.push(
      `"${name || '(empty)'}" is not a filter this template can use (at ${offset}). `
      + `Use one of: ${SUPPORTED_FILTERS.join(', ')}.`,
    );
    return null;
  }
  const args = pieces.slice(1).map(parseFilterArg);
  if (name === 'truncate') {
    const size = Number(args[0]);
    if (!Number.isFinite(size) || size < 1 || size > MAX.maxOutput) {
      errors.push('truncate needs a number from 1 to 8000, like truncate:80 (at ' + `${offset}).`);
      return null;
    }
    args[0] = Math.trunc(size);
  }
  return { name, args };
}

function parseVarExpression(text, offset, errors) {
  const parts = splitQuoted(text, '|');
  const path = parts[0].trim();
  if (!isVarPath(path)) {
    errors.push(`"${path || '(empty)'}" is not a valid name at ${offset}. Use letters, digits, _ and dots, like {user.name}.`);
    return null;
  }
  const filters = [];
  for (const raw of parts.slice(1)) {
    const filter = parseFilter(raw, offset, errors);
    if (filter) filters.push(filter);
  }
  return { path, filters };
}

function parseEachTag(body, offset, errors) {
  const match = EACH_RE.exec(body);
  if (!match) {
    errors.push(`Write a loop as {each items as item} (at ${offset}).`);
    return null;
  }
  const [, path, item, index] = match;
  if (!isVarPath(path)) {
    errors.push(`"${path}" is not a valid list name in this loop (at ${offset}).`);
    return null;
  }
  if (!isPlainName(item)) {
    errors.push(`"${item}" is not a valid loop name (at ${offset}).`);
    return null;
  }
  if (index !== undefined && !isPlainName(index)) {
    errors.push(`"${index}" is not a valid index name (at ${offset}).`);
    return null;
  }
  return { path, item, index: index ?? null };
}

function pushTag(tokens, inner, offset, errors) {
  if (inner.startsWith('/')) {
    const name = inner.slice(1).trim();
    if (name === 'if' || name === 'each') tokens.push({ type: 'close', name, offset });
    else errors.push(`Only {/if} and {/each} can close a block, not {${inner}} (at ${offset}).`);
    return;
  }
  if (inner === 'else') {
    tokens.push({ type: 'else', offset });
    return;
  }
  if (/^if\b/.test(inner)) {
    const body = inner.slice(2).trim();
    if (body === '') {
      errors.push(`The {if} at ${offset} needs a condition, like {if user.id}.`);
      return;
    }
    tokens.push({ type: 'if', test: parseTest(body, offset, errors), offset });
    return;
  }
  if (/^each\b/.test(inner)) {
    const node = parseEachTag(inner, offset, errors);
    if (node) tokens.push({ type: 'each', ...node, offset });
    return;
  }
  if (!/^[A-Za-z_$]/.test(inner)) return; // not a template tag: keep it as text
  const expr = parseVarExpression(inner, offset, errors);
  if (expr) tokens.push({ type: 'var', expr, offset });
}

function tokenize(source, errors) {
  const tokens = [];
  let text = '';
  let textStart = 0;
  let index = 0;

  const flush = (offset) => {
    if (text !== '') {
      tokens.push({ type: 'text', value: text, offset: textStart });
      text = '';
    }
    textStart = offset;
  };

  while (index < source.length) {
    const char = source[index];
    if (char === '{') {
      if (source[index + 1] === '{') {
        if (text === '') textStart = index;
        text += '{';
        index += 2;
        continue;
      }
      const end = source.indexOf('}', index + 1);
      if (end === -1) {
        if (text === '') textStart = index;
        text += source.slice(index);
        break;
      }
      const inner = source.slice(index + 1, end).trim();
      const isTag = inner !== ''
        && !inner.includes('{')
        && !inner.includes('\n')
        && /^[A-Za-z_$/]/.test(inner);
      if (!isTag) {
        if (text === '') textStart = index;
        text += source.slice(index, end + 1);
        index = end + 1;
        continue;
      }
      flush(index);
      pushTag(tokens, inner, index, errors);
      index = end + 1;
      continue;
    }
    if (char === '}' && source[index + 1] === '}') {
      if (text === '') textStart = index;
      text += '}';
      index += 2;
      continue;
    }
    if (text === '') textStart = index;
    text += char;
    index += 1;
  }
  flush(source.length);
  return tokens;
}

// ---- Parsing: conditions -----------------------------------------------------------------------

function tokenizeTest(text) {
  const tokens = [];
  const errors = [];
  let index = 0;

  while (index < text.length) {
    const char = text[index];
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      const quote = char;
      let value = '';
      let position = index + 1;
      let closed = false;
      while (position < text.length) {
        const current = text[position];
        if (current === '\\' && position + 1 < text.length) {
          value += text[position + 1];
          position += 2;
          continue;
        }
        if (current === quote) {
          closed = true;
          position += 1;
          break;
        }
        value += current;
        position += 1;
      }
      if (!closed) errors.push('A quoted value in this condition is missing its closing quote.');
      tokens.push({ type: 'literal', value });
      index = position;
      continue;
    }
    if (char === '=') {
      if (text[index + 1] === '=') {
        tokens.push({ type: 'op', value: '==' });
        index += 2;
        continue;
      }
      errors.push('Use == to compare two values.');
      index += 1;
      continue;
    }
    if (char === '!') {
      if (text[index + 1] === '=') {
        tokens.push({ type: 'op', value: '!=' });
        index += 2;
        continue;
      }
      tokens.push({ type: 'op', value: '!' });
      index += 1;
      continue;
    }
    if (char === '>' || char === '<') {
      const two = `${char}${text[index + 1] === '=' ? '=' : ''}`;
      tokens.push({ type: 'op', value: two });
      index += two.length;
      continue;
    }
    if (char === '&' || char === '|') {
      errors.push('Use the words "and" and "or" instead of && and ||.');
      index += text[index + 1] === char ? 2 : 1;
      continue;
    }
    let position = index;
    while (position < text.length && !/\s/.test(text[position]) && !'"<>=!&|'.includes(text[position])) {
      position += 1;
    }
    const word = text.slice(index, position);
    index = position;
    if (word === 'and' || word === 'or' || word === 'contains') {
      tokens.push({ type: 'op', value: word });
      continue;
    }
    if (word === 'true') {
      tokens.push({ type: 'literal', value: true });
      continue;
    }
    if (word === 'false') {
      tokens.push({ type: 'literal', value: false });
      continue;
    }
    if (word === 'null') {
      tokens.push({ type: 'literal', value: null });
      continue;
    }
    if (NUMBER_RE.test(word)) {
      tokens.push({ type: 'literal', value: Number(word) });
      continue;
    }
    if (!isVarPath(word)) {
      errors.push(`"${word}" is not a valid name in this condition.`);
      continue;
    }
    tokens.push({ type: 'path', path: word });
  }

  return { tokens, errors };
}

function parseTest(text, offset, errors) {
  const lexed = tokenizeTest(text);
  for (const message of lexed.errors) errors.push(`${message} (condition at ${offset})`);
  const tokens = lexed.tokens;
  let position = 0;

  const peek = () => tokens[position];
  const take = () => tokens[position++];
  const isOp = (value) => Boolean(peek()) && peek().type === 'op' && peek().value === value;

  const parseUnary = () => {
    if (isOp('!')) {
      take();
      return { type: 'not', value: parseUnary() };
    }
    const left = parsePrimary();
    const next = peek();
    if (next && next.type === 'op' && COMPARE_OPS.has(next.value)) {
      take();
      return { type: 'compare', op: next.value, left, right: parsePrimary() };
    }
    return left;
  };

  const parsePrimary = () => {
    const token = take();
    if (!token) {
      errors.push(`The condition at ${offset} is missing a value.`);
      return { type: 'literal', value: false };
    }
    if (token.type === 'op' && token.value === '!') return { type: 'not', value: parseUnary() };
    if (token.type === 'literal') return { type: 'literal', value: token.value };
    if (token.type === 'path') return { type: 'path', path: token.path };
    errors.push(`"${token.value}" cannot appear there in the condition at ${offset}.`);
    return { type: 'literal', value: false };
  };

  const parseAnd = () => {
    let node = parseUnary();
    while (isOp('and')) {
      take();
      node = { type: 'and', left: node, right: parseUnary() };
    }
    return node;
  };

  const parseOr = () => {
    let node = parseAnd();
    while (isOp('or')) {
      take();
      node = { type: 'or', left: node, right: parseAnd() };
    }
    return node;
  };

  const tree = parseOr();
  if (position < tokens.length) {
    errors.push(`Unexpected "${tokens[position].value}" in the condition at ${offset}.`);
  }
  return tree;
}

// ---- Parsing: tree -----------------------------------------------------------------------------

function targetChildren(frame) {
  if (frame.kind === 'if' && frame.phase === 'else') {
    if (!frame.target.elseChildren) frame.target.elseChildren = [];
    return frame.target.elseChildren;
  }
  return frame.target.children;
}

function parseTree(source, errors) {
  const root = { type: 'root', children: [] };
  const stack = [{ target: root, kind: 'root', phase: null }];
  const current = () => stack[stack.length - 1];

  for (const token of tokenize(source, errors)) {
    const frame = current();
    if (token.type === 'text') {
      targetChildren(frame).push({ type: 'text', value: token.value });
      continue;
    }
    if (token.type === 'var') {
      targetChildren(frame).push({ type: 'var', expr: token.expr, offset: token.offset });
      continue;
    }
    if (token.type === 'if' || token.type === 'each') {
      if (stack.length > MAX.maxDepth) {
        errors.push(`Blocks can be nested ${MAX.maxDepth} deep at most (at ${token.offset}).`);
        continue;
      }
      const node = token.type === 'if'
        ? { type: 'if', test: token.test, children: [], elseChildren: null, offset: token.offset }
        : { type: 'each', path: token.path, item: token.item, index: token.index, children: [], offset: token.offset };
      targetChildren(frame).push(node);
      stack.push({ target: node, kind: token.type, phase: 'then' });
      continue;
    }
    if (token.type === 'else') {
      if (frame.kind !== 'if') {
        errors.push('{else} only works inside an {if} block.');
        continue;
      }
      if (frame.phase === 'else') {
        errors.push('An {if} block can only have one {else}.');
        continue;
      }
      frame.phase = 'else';
      continue;
    }
    if (token.type === 'close') {
      if (frame.kind !== token.name) {
        errors.push(`{/${token.name}} does not match the block that is open (at ${token.offset}).`);
        continue;
      }
      stack.pop();
    }
  }

  if (stack.length > 1) {
    const open = stack[stack.length - 1];
    errors.push(`Close every {${open.kind}} block with {/${open.kind}}.`);
  }
  return root;
}

// ---- Lookup ------------------------------------------------------------------------------------

function safeGet(source, key) {
  if (!key || FORBIDDEN_KEYS.has(key)) return undefined;
  if (source === null || source === undefined) return undefined;
  if (typeof source === 'string') {
    if (key === 'length') return source.length;
    if (/^\d+$/.test(key)) return source[Number(key)];
    return undefined;
  }
  if (typeof source !== 'object' && typeof source !== 'function') return undefined;
  if (!Object.hasOwn(source, key)) return undefined;
  return source[key];
}

function walk(value, segments) {
  let current = value;
  for (const segment of segments) {
    current = safeGet(current, segment);
    if (current === undefined) return undefined;
  }
  return current;
}

function resolvePath(path, context) {
  const segments = path.split('.');
  for (let level = context.scopes.length - 1; level >= 0; level -= 1) {
    const scope = context.scopes[level];
    if (scope.has(segments[0])) return walk(scope.get(segments[0]), segments.slice(1));
  }
  const root = safeGet(context.vars, segments[0]);
  if (root !== undefined && root !== null) return walk(root, segments.slice(1));
  // Flat keys such as 'user.name' are what fill() in util.js has always used.
  return segments.length > 1 ? safeGet(context.vars, path) : root;
}

// ---- Filters -----------------------------------------------------------------------------------

const ESCAPES = Object.freeze({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' });

function titleCase(value) {
  return value.replace(/[\p{L}\p{N}']+/gu, (word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase());
}

function applyFilter(filter, value, context) {
  const args = filter.args;
  switch (filter.name) {
    case 'upper':
      return asText(value).toUpperCase();
    case 'lower':
      return asText(value).toLowerCase();
    case 'title':
      return titleCase(asText(value));
    case 'trim':
      return asText(value).trim();
    case 'truncate': {
      const size = args[0] ?? 80;
      const text = asText(value);
      return text.length > size ? text.slice(0, size) : text;
    }
    case 'default': {
      const empty = value === undefined || value === null || value === ''
        || (Array.isArray(value) && value.length === 0);
      return empty ? (args.length > 0 ? args[0] : '') : value;
    }
    case 'number': {
      const number = Number(value);
      if (!Number.isFinite(number)) return asText(value);
      return number.toLocaleString(context.locale);
    }
    case 'plural': {
      const number = Number(value);
      const count = Number.isFinite(number) ? number : 0;
      const one = args[0] === undefined ? '' : asText(args[0]);
      const many = args[1] === undefined ? one : asText(args[1]);
      return `${count} ${count === 1 ? one : many}`.trim();
    }
    case 'escape':
      return asText(value).replace(/[&<>"']/g, (char) => ESCAPES[char]);
    case 'len':
      if (Array.isArray(value)) return String(value.length);
      if (typeof value === 'string') return String(value.length);
      if (isObject(value)) return String(Object.keys(value).length);
      return '0';
    case 'join': {
      if (!Array.isArray(value)) return asText(value);
      const separator = args[0] === undefined ? ', ' : asText(args[0]);
      return value.map(stringify).join(separator);
    }
    default:
      return value;
  }
}

function evalVar(expr, context) {
  let value = resolvePath(expr.path, context);
  for (const filter of expr.filters) value = applyFilter(filter, value, context);
  if (value === undefined || value === null) return context.keepUnknown ? `{${expr.path}}` : '';
  return stringify(value);
}

// ---- Conditions --------------------------------------------------------------------------------

function looseEquals(left, right) {
  if (left === right) return true;
  if (isObject(left) || isObject(right)) return false;
  return stringify(left) === stringify(right);
}

function containsValue(haystack, needle) {
  if (Array.isArray(haystack)) {
    return haystack.some((entry) => looseEquals(entry, needle));
  }
  const text = asText(haystack).toLowerCase();
  const search = asText(needle).toLowerCase();
  if (search === '') return false;
  return text.includes(search);
}

function numericPair(left, right) {
  const toNumber = (value) => {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (value instanceof Date) return value.getTime();
    if (typeof value === 'string' && value.trim() !== '' && NUMBER_RE.test(value.trim())) return Number(value.trim());
    return null;
  };
  const a = toNumber(left);
  const b = toNumber(right);
  return a === null || b === null ? null : [a, b];
}

function compareValues(op, left, right) {
  if (op === '==') return looseEquals(left, right);
  if (op === '!=') return !looseEquals(left, right);
  if (op === 'contains') return containsValue(left, right);
  const numbers = numericPair(left, right);
  if (numbers) {
    const [a, b] = numbers;
    if (op === '>') return a > b;
    if (op === '>=') return a >= b;
    if (op === '<') return a < b;
    return a <= b;
  }
  const a = asText(left);
  const b = asText(right);
  if (op === '>') return a > b;
  if (op === '>=') return a >= b;
  if (op === '<') return a < b;
  return a <= b;
}

function evaluateTest(node, context) {
  if (!node) return false;
  switch (node.type) {
    case 'or':
      return evaluateTest(node.left, context) || evaluateTest(node.right, context);
    case 'and':
      return evaluateTest(node.left, context) && evaluateTest(node.right, context);
    case 'not':
      return !truthy(evaluateTest(node.value, context));
    case 'compare':
      return compareValues(node.op, evaluateOperand(node.left, context), evaluateOperand(node.right, context));
    case 'path':
      return resolvePath(node.path, context);
    case 'literal':
      return node.value;
    default:
      return false;
  }
}

function evaluateOperand(node, context) {
  if (!node) return undefined;
  if (node.type === 'path') return resolvePath(node.path, context);
  if (node.type === 'literal') return node.value;
  return evaluateTest(node, context);
}

// ---- Rendering ---------------------------------------------------------------------------------

function appendOutput(context, value) {
  if (context.out.length >= context.maxOutput) return;
  const text = String(value);
  if (text === '') return;
  const room = context.maxOutput - context.out.length;
  if (text.length <= room) {
    context.out.parts.push(text);
    context.out.length += text.length;
    return;
  }
  context.out.parts.push(text.slice(0, room));
  context.out.length += room;
}

function renderChildren(children, context) {
  for (const child of children) {
    if (context.out.length >= context.maxOutput) return;
    switch (child.type) {
      case 'text':
        appendOutput(context, child.value);
        break;
      case 'var':
        appendOutput(context, evalVar(child.expr, context));
        break;
      case 'if': {
        const branch = truthy(evaluateTest(child.test, context)) ? child.children : child.elseChildren;
        if (branch) renderChildren(branch, context);
        break;
      }
      case 'each':
        renderEach(child, context);
        break;
      default:
        break;
    }
  }
}

function renderEach(node, context) {
  const list = resolvePath(node.path, context);
  if (!Array.isArray(list) || list.length === 0) return;
  const limit = Math.min(list.length, context.maxIterations);
  for (let position = 0; position < limit; position += 1) {
    if (context.out.length >= context.maxOutput) return;
    const scope = new Map([[node.item, list[position]]]);
    if (node.index) scope.set(node.index, position);
    context.scopes.push(scope);
    try {
      renderChildren(node.children, context);
    } finally {
      context.scopes.pop();
    }
  }
}

// ---- Public API --------------------------------------------------------------------------------

// Renders `source` with `vars`. Missing values render as an empty string unless options.keepUnknown
// is set. Anything the parser could not read is thrown as a TemplateError, so authoring mistakes are
// loud while a saved template is still safe to render.
export function evaluateTemplate(source, vars = {}, options = {}) {
  if (typeof source !== 'string') throw new TemplateError('A template must be text.');
  if (source.length > MAX.maxSource) {
    throw new TemplateError(`That template is longer than ${MAX.maxSource} characters.`);
  }
  const errors = [];
  const tree = parseTree(source, errors);
  if (errors.length > 0) throw new TemplateError(errors[0]);

  const requested = Number(options?.maxOutput);
  const maxOutput = Number.isFinite(requested) && requested > 0
    ? Math.min(Math.trunc(requested), MAX.maxOutput)
    : MAX.maxOutput;

  const context = {
    vars: isObject(vars) ? vars : {},
    scopes: [],
    out: { parts: [], length: 0 },
    maxOutput,
    maxIterations: MAX.maxIterations,
    locale: typeof options?.locale === 'string' && options.locale !== '' ? options.locale : 'en-US',
    keepUnknown: options?.keepUnknown === true,
  };

  renderChildren(tree.children, context);
  return context.out.parts.join('');
}

function collectTestVars(node, used, bound) {
  if (!node) return;
  if (node.type === 'path') {
    if (!bound.has(node.path.split('.')[0])) used.add(node.path);
    return;
  }
  if (node.type === 'compare') {
    collectTestVars(node.left, used, bound);
    collectTestVars(node.right, used, bound);
    return;
  }
  if (node.type === 'and' || node.type === 'or') {
    collectTestVars(node.left, used, bound);
    collectTestVars(node.right, used, bound);
    return;
  }
  if (node.type === 'not') collectTestVars(node.value, used, bound);
}

// Loop names shadow outer variables, so they are never reported as something the caller must supply.
function collectVars(node, used, bound = new Set()) {
  if (!node) return;
  if (node.type === 'var') {
    if (node.expr && !bound.has(node.expr.path.split('.')[0])) used.add(node.expr.path);
    return;
  }
  if (node.type === 'each') {
    if (!bound.has(node.path.split('.')[0])) used.add(node.path);
    const inner = new Set(bound);
    inner.add(node.item);
    if (node.index) inner.add(node.index);
    for (const child of node.children ?? []) collectVars(child, used, inner);
    return;
  }
  if (node.type === 'if') {
    collectTestVars(node.test, used, bound);
    for (const child of node.children ?? []) collectVars(child, used, bound);
    for (const child of node.elseChildren ?? []) collectVars(child, used, bound);
    return;
  }
  for (const child of node.children ?? []) collectVars(child, used, bound);
}

// Checks a template before it is saved. `allowedVars` (optional) limits which variables it may use;
// naming a parent such as user also allows user.name.
export function validateTemplateExpr(source, allowedVars = null) {
  const errors = [];
  const usedVars = new Set();
  if (typeof source !== 'string') {
    return { valid: false, errors: ['A template must be text.'], usedVars: [] };
  }
  if (source.length === 0) {
    return { valid: true, errors: [], usedVars: [] };
  }
  if (source.length > MAX.maxSource) {
    errors.push(`That template is longer than ${MAX.maxSource} characters.`);
  }
  const tree = parseTree(source, errors);
  collectVars(tree, usedVars);

  if (Array.isArray(allowedVars)) {
    const allowed = allowedVars
      .filter((entry) => typeof entry === 'string' && entry.trim() !== '')
      .map((entry) => entry.trim());
    for (const path of usedVars) {
      const ok = allowed.some((entry) => entry === path || path.startsWith(`${entry}.`));
      if (!ok) {
        errors.push(`{${path}} is not one of the variables this template can use. Available: ${allowed.join(', ') || 'none'}.`);
      }
    }
  }

  return { valid: errors.length === 0, errors, usedVars: [...usedVars].sort() };
}
