/**
 * Tolerant JSON parser for real-world TVBox / 影视仓 configs.
 *
 * Public configs frequently contain a BOM, `//` comments, trailing commas and
 * even raw newlines inside string values. Strict JSON.parse rejects all of
 * them, which is why a dead-simple aggregator loses sources that a TVBox
 * client happily accepts.
 */
export function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function parseLooseJson(input) {
  if (typeof input !== 'string') {
    throw new TypeError('parseLooseJson expects a string');
  }
  const cleaned = cleanJson(stripBom(input));
  try {
    return JSON.parse(cleaned);
  } catch (error) {
    const wrapped = new SyntaxError(`无法解析 JSON：${error.message}`);
    wrapped.cause = error;
    throw wrapped;
  }
}

/**
 * Remove comments and trailing commas outside strings, and escape raw control
 * characters inside strings. Everything else is preserved byte for byte.
 */
export function cleanJson(text) {
  const out = [];
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];

    if (inString) {
      if (escaped) {
        out.push(char);
        escaped = false;
        continue;
      }
      if (char === '\\') {
        out.push(char);
        escaped = true;
        continue;
      }
      if (char === '"') {
        out.push(char);
        inString = false;
        continue;
      }
      if (char.charCodeAt(0) < 0x20) {
        out.push(escapeControlChar(char));
        continue;
      }
      out.push(char);
      continue;
    }

    if (char === '"') {
      inString = true;
      out.push(char);
      continue;
    }

    // Line comment: drop everything up to (but keep) the newline.
    if (char === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n') i += 1;
      if (i < text.length) out.push('\n');
      continue;
    }

    // Block comment: drop it entirely.
    if (char === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 1; // skip the '/' of the closing marker
      continue;
    }

    // Trailing comma: skip it when the next significant token closes a container.
    if (char === ',') {
      const next = nextSignificant(text, i + 1);
      if (next === '}' || next === ']') continue;
      out.push(char);
      continue;
    }

    out.push(char);
  }

  return out.join('');
}

function escapeControlChar(char) {
  switch (char) {
    case '\n':
      return '\\n';
    case '\r':
      return '\\r';
    case '\t':
      return '\\t';
    case '\b':
      return '\\b';
    case '\f':
      return '\\f';
    default:
      return `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
  }
}

/** Next non-whitespace, non-comment character (used for trailing comma detection). */
function nextSignificant(text, start) {
  let index = start;
  while (index < text.length) {
    const char = text[index];
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (char === '/' && text[index + 1] === '/') {
      index += 2;
      while (index < text.length && text[index] !== '\n') index += 1;
      continue;
    }
    if (char === '/' && text[index + 1] === '*') {
      index += 2;
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) index += 1;
      index += 2;
      continue;
    }
    return char;
  }
  return undefined;
}
