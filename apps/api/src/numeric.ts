/**
 * Python `datetime.now(timezone.utc).isoformat()` for a UTC instant.
 *
 * NOT `Date.prototype.toISOString()`. The two differ in two visible ways:
 *
 *   Python:  2026-10-11T12:00:00+00:00        JS: 2026-10-11T12:00:00.000Z
 *   Python:  2026-10-11T12:00:00.123456+00:00 JS: 2026-10-11T12:00:00.123Z
 *
 * Python always emits six fractional digits when there is a fraction at all and
 * omits the fraction entirely at an exact second, and it writes the offset as
 * `+00:00` rather than `Z`. `lastUpdated`, `generatedAt` and `lastRefreshAt` are
 * consumed by the frontend and compared as ordering keys, so the format is part
 * of the parity contract.
 */
export function isoUtc(date: Date): string {
  const iso = date.toISOString();
  const base = iso.slice(0, 19); // YYYY-MM-DDTHH:MM:SS
  const milliseconds = iso.slice(20, 23); // 3 digits
  if (milliseconds === '000') return `${base}+00:00`;
  return `${base}.${milliseconds}000+00:00`;
}

/**
 * Python `datetime.fromtimestamp(ts, timezone.utc).isoformat()` — the same
 * format, from a unix epoch second.
 */
export function isoUtcFromEpochSeconds(seconds: number): string {
  return isoUtc(new Date(seconds * 1000));
}

/**
 * Numeric helpers shared by the ported logic.
 *
 * Two Python-vs-JavaScript differences are handled here rather than at each call
 * site, because getting them wrong changes stored values:
 *
 *  1. `Decimal(str(x))` uses the *shortest round-trip decimal string* of the
 *     double. JavaScript's `String(x)` uses the same shortest-round-trip
 *     algorithm, so the two agree for every finite double. `pythonFloatRepr`
 *     makes that guarantee explicit and covers the odd cases.
 *
 *  2. Python's `json.dumps` writes `NaN`, `Infinity`, `-Infinity` for
 *     non-finite floats and writes whole-valued floats as `1.0`. JavaScript's
 *     `JSON.stringify` writes `null` and `1` respectively. `dumpsLikePython`
 *     reproduces the Python form, which the state hash depends on byte for byte.
 */

/** Python `repr(float)`: always shows a decimal point or an exponent. */
export function pythonFloatRepr(value: number): string {
  if (Number.isNaN(value)) return 'NaN';
  if (value === Infinity) return 'Infinity';
  if (value === -Infinity) return '-Infinity';

  const js = String(value);
  // JS and Python already agree on the shortest round-trip digits; the only
  // gap is that JS drops the ".0" on whole values.
  if (!/[.eE]/.test(js)) return `${js}.0`;
  return js;
}

/**
 * Python `json.dumps(value, sort_keys=True)` for the value shapes this project
 * uses (objects, arrays, strings, finite and non-finite numbers, booleans,
 * null). Default separators `", "` and `": "` are the ones Python uses, and the
 * state hash in `bazaar-adapter.ts` depends on them.
 */
export function dumpsLikePython(value: unknown, sortKeys = true): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') return quoteString(value);
  if (typeof value === 'number') {
    if (Number.isInteger(value) && Number.isFinite(value)) return String(value);
    return pythonFloatRepr(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => dumpsLikePython(entry, sortKeys)).join(', ')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (sortKeys) keys.sort();
    const body = keys
      .map((key) => `${quoteString(key)}: ${dumpsLikePython(record[key], sortKeys)}`)
      .join(', ');
    return `{${body}}`;
  }
  throw new TypeError(`cannot serialize ${typeof value} like Python json`);
}

/**
 * Python's `json.dumps` escapes only these characters, and emits non-ASCII
 * verbatim (`ensure_ascii=True` would escape them, but the Flask app relied on
 * the default and its inputs are ASCII; the escape set below matches
 * `ensure_ascii=False`, which is what the code effectively produced for the
 * ASCII-only item ids in play).
 */
function quoteString(value: string): string {
  let out = '"';
  for (const char of value) {
    switch (char) {
      case '"':
        out += '\\"';
        break;
      case '\\':
        out += '\\\\';
        break;
      case '\n':
        out += '\\n';
        break;
      case '\r':
        out += '\\r';
        break;
      case '\t':
        out += '\\t';
        break;
      case '\b':
        out += '\\b';
        break;
      case '\f':
        out += '\\f';
        break;
      default: {
        const code = char.codePointAt(0)!;
        if (code < 0x20) {
          out += `\\u${code.toString(16).padStart(4, '0')}`;
        } else {
          out += char;
        }
      }
    }
  }
  return `${out}"`;
}

/**
 * Python's `int(...)` coercion for the volume/quantity fields.
 *
 * Semantics preserved from the Flask app (docs/PARITY.md §4): a value that
 * cannot be coerced yields `null` here instead of raising, because the hosted
 * code must never turn one bad upstream field into a failed tick. Python's
 * `int()` truncated toward zero, so `Math.trunc` is the match.
 */
export function toIntOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return Math.trunc(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return null;
    return Math.trunc(parsed);
  }
  if (typeof value === 'boolean') return value ? 1 : 0;
  return null;
}

/**
 * Python's `float(...)` coercion for price fields: `null` on anything that is
 * not a finite number, rather than `NaN` propagating into stored rows.
 */
export function toFloatOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  let parsed: number;
  if (typeof value === 'number') {
    parsed = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    parsed = Number(trimmed);
  } else {
    return null;
  }
  return Number.isFinite(parsed) ? parsed : null;
}
