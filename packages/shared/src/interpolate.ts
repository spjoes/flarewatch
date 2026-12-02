/**
 * `${NAME}` placeholders in config strings, resolved from a lookup such as a Worker's env.
 *
 * - `${NAME}` takes the variable's text. NAME is a letter or `_`, then letters, digits or `_`.
 * - `$${` writes a literal `${`.
 * - Any other `${` is malformed. A lone `$`, `$NAME` and `$MSG` stay as written.
 *
 * Resolution is one pass: a value that itself holds `${...}` is used as is, never read again.
 */

import type { JsonObject } from './types';
import { isJsonObject } from './utils';

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Enough of a malformed placeholder to find it in the config. */
const MAX_QUOTED = 40;

export type PlaceholderIssue =
  | { kind: 'missing'; name: string }
  | { kind: 'empty'; name: string }
  | { kind: 'not-text'; name: string }
  | { kind: 'malformed'; text: string };

type Token = { literal: string } | { name: string } | { malformed: string };

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let literal = '';
  let index = 0;
  while (index < text.length) {
    if (text.startsWith('$${', index)) {
      literal += '${';
      index += 3;
      continue;
    }
    if (!text.startsWith('${', index)) {
      literal += text[index];
      index++;
      continue;
    }
    if (literal) tokens.push({ literal });
    literal = '';
    const close = text.indexOf('}', index + 2);
    const name = close === -1 ? undefined : text.slice(index + 2, close);
    if (name !== undefined && NAME.test(name)) {
      tokens.push({ name });
      index = close + 1;
    } else {
      const end = close === -1 ? text.length : close + 1;
      tokens.push({ malformed: text.slice(index, end) });
      index = end;
    }
  }
  if (literal) tokens.push({ literal });
  return tokens;
}

/** Whether the text holds a placeholder, well formed or not. An escaped `$${` is not one. */
export function hasPlaceholders(text: string): boolean {
  return tokenize(text).some((token) => !('literal' in token));
}

/** The names of the well-formed placeholders in the text, each once. */
export function placeholderNames(text: string): string[] {
  return [...new Set(tokenize(text).flatMap((token) => ('name' in token ? [token.name] : [])))];
}

/** The malformed placeholders in the text, shortened to quote in a message. */
export function malformedPlaceholders(text: string): string[] {
  return tokenize(text).flatMap((token) =>
    'malformed' in token ? [shorten(token.malformed)] : [],
  );
}

function shorten(text: string): string {
  return text.length > MAX_QUOTED ? `${text.slice(0, MAX_QUOTED)}…` : text;
}

/** Text for an issue. It names the variable and never quotes its value. */
export function describePlaceholderIssue(issue: PlaceholderIssue): string {
  switch (issue.kind) {
    case 'missing':
      return `environment variable ${issue.name} is not set`;
    case 'empty':
      return `environment variable ${issue.name} is empty`;
    case 'not-text':
      return `${issue.name} is a binding, not a text variable or secret`;
    case 'malformed':
      return `malformed placeholder ${JSON.stringify(shorten(issue.text))}: write \${NAME} with letters, digits and _, or $\${ for a literal \${`;
    default: {
      const unexpected: never = issue;
      return String(unexpected);
    }
  }
}

/** A variable's text, or why there is none. An empty value counts as an issue, never as ''. */
export type Lookup = (name: string) => unknown;

export type Interpolated<T> = {
  value: T;
  /** Each issue once. When there is any, `value` must not be used. */
  issues: PlaceholderIssue[];
  /** The variables the value took, by name. */
  used: Map<string, string>;
};

/** An object literal's kind of object; a Date or other class instance is kept as it is. */
function isPlainObject(value: unknown): value is JsonObject {
  if (!isJsonObject(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * The value with each placeholder in its strings, at any depth of arrays and plain objects,
 * replaced. Other values keep their type and identity. Nothing is mutated: a changed array or
 * object is a copy, and an unchanged one is returned as it was.
 */
export function interpolate<T>(value: T, lookup: Lookup): Interpolated<T> {
  const issues = new Map<string, PlaceholderIssue>();
  const used = new Map<string, string>();

  const resolveName = (name: string): string | undefined => {
    const known = used.get(name);
    if (known !== undefined) return known;
    const raw = lookup(name);
    const issue: PlaceholderIssue | undefined =
      raw === undefined || raw === null
        ? { kind: 'missing', name }
        : typeof raw !== 'string'
          ? { kind: 'not-text', name }
          : raw === ''
            ? { kind: 'empty', name }
            : undefined;
    if (issue) {
      issues.set(`${issue.kind}:${name}`, issue);
      return undefined;
    }
    if (typeof raw !== 'string') return undefined;
    used.set(name, raw);
    return raw;
  };

  const walkString = (text: string): string => {
    if (!text.includes('${')) return text;
    let result = '';
    for (const token of tokenize(text)) {
      if ('literal' in token) result += token.literal;
      else if ('malformed' in token)
        issues.set(`malformed:${token.malformed}`, { kind: 'malformed', text: token.malformed });
      else result += resolveName(token.name) ?? '';
    }
    return result;
  };

  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') return walkString(node);
    if (Array.isArray(node)) {
      const items: unknown[] = node.map(walk);
      return items.every((item, index) => item === node[index]) ? node : items;
    }
    if (isPlainObject(node)) {
      let changed = false;
      const entries = Object.entries(node).map(([key, item]) => {
        const next = walk(item);
        if (next !== item) changed = true;
        return [key, next] as const;
      });
      return changed ? Object.fromEntries(entries) : node;
    }
    return node;
  };

  const result = walk(value);
  return {
    // SAFETY: walk keeps every node's shape: a string stays a string, an array an array of the
    // same length, a plain object an object with the same keys, and anything else is returned
    // unchanged. So the result has the type of the input.
    value: result as T,
    issues: [...issues.values()],
    used,
  };
}
