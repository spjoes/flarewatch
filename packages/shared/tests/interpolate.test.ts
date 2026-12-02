import { describe, expect, it } from 'vite-plus/test';
import {
  describePlaceholderIssue,
  hasPlaceholders,
  interpolate,
  malformedPlaceholders,
  placeholderNames,
  type Lookup,
} from '../src/interpolate';

const vars = {
  HOST: 'lexi.internal',
  PORT: '8989',
  PROTOCOL: 'http',
  URL: 'https://sonarr.example.com/ping',
  EMPTY: '',
  BINDING: { fetch: () => undefined },
  SPECIAL: 'p@ss:w/rd?&=#%$\\"\'`\n\t{}',
  NESTED: '${HOST}',
};
const lookup: Lookup = (name) => {
  const value: unknown = Object.getOwnPropertyDescriptor(vars, name)?.value;
  return value;
};

describe('interpolate', () => {
  it('replaces a whole value', () => {
    expect(interpolate('${URL}', lookup).value).toBe('https://sonarr.example.com/ping');
  });

  it('replaces a placeholder inside a string', () => {
    expect(interpolate('http://${HOST}:8989/ping', lookup).value).toBe(
      'http://lexi.internal:8989/ping',
    );
  });

  it('replaces several placeholders in one string', () => {
    const result = interpolate('${PROTOCOL}://${HOST}:${PORT}/health', lookup);
    expect(result.value).toBe('http://lexi.internal:8989/health');
    expect(result.issues).toEqual([]);
    expect([...result.used.keys()].sort()).toEqual(['HOST', 'PORT', 'PROTOCOL']);
  });

  it('walks nested objects and arrays', () => {
    const value = {
      target: 'http://${HOST}',
      headers: { Authorization: 'Bearer ${PORT}' },
      list: ['${PROTOCOL}', ['${HOST}', { deep: '${PORT}' }]],
    };
    expect(interpolate(value, lookup).value).toEqual({
      target: 'http://lexi.internal',
      headers: { Authorization: 'Bearer 8989' },
      list: ['http', ['lexi.internal', { deep: '8989' }]],
    });
  });

  it('keeps every other value and its type', () => {
    const date = new Date(0);
    const callback = () => undefined;
    const value = {
      count: 3,
      ok: true,
      none: null,
      missing: undefined,
      codes: [200, 204],
      date,
      callback,
    };
    const result = interpolate(value, lookup);
    expect(result.value).toBe(value);
    expect(result.value.date).toBe(date);
    expect(result.value.callback).toBe(callback);
  });

  it('never mutates its input and copies only what changed', () => {
    const untouched = { codes: [200] };
    const value = { target: '${URL}', untouched, list: ['${HOST}'] };
    const before = structuredClone(value);
    const result = interpolate(value, lookup);
    expect(value).toEqual(before);
    expect(result.value).not.toBe(value);
    expect(result.value.list).not.toBe(value.list);
    expect(result.value.untouched).toBe(untouched);
  });

  it('reports a missing variable by name and never leaves an empty string in its place', () => {
    const result = interpolate({ a: 'http://${NOPE}/x', b: '${NOPE}' }, lookup);
    expect(result.issues).toEqual([{ kind: 'missing', name: 'NOPE' }]);
    expect(describePlaceholderIssue(result.issues[0]!)).toBe(
      'environment variable NOPE is not set',
    );
  });

  it('reports an empty variable', () => {
    expect(interpolate('${EMPTY}', lookup).issues).toEqual([{ kind: 'empty', name: 'EMPTY' }]);
  });

  it('reports a binding, which is not text', () => {
    expect(interpolate('${BINDING}', lookup).issues).toEqual([
      { kind: 'not-text', name: 'BINDING' },
    ]);
  });

  it.each(['${', '${}', '${1ABC}', '${A-B}', '${A B}', 'x ${HOST', '${${HOST}}'])(
    'reports %j as malformed',
    (text) => {
      const [issue] = interpolate(text, lookup).issues;
      expect(issue?.kind).toBe('malformed');
      expect(describePlaceholderIssue(issue!)).toContain('malformed placeholder');
    },
  );

  it('writes $${ as a literal ${ and leaves $NAME and $MSG alone', () => {
    const result = interpolate('$${HOST} costs $5, says $MSG at ${HOST}', lookup);
    expect(result.value).toBe('${HOST} costs $5, says $MSG at lexi.internal');
    expect(result.issues).toEqual([]);
  });

  it('inserts special characters exactly as they are', () => {
    expect(interpolate('pre-${SPECIAL}-post', lookup).value).toBe(`pre-${vars.SPECIAL}-post`);
  });

  it('never reads a resolved value again', () => {
    const result = interpolate('${NESTED}', lookup);
    expect(result.value).toBe('${HOST}');
    expect([...result.used.keys()]).toEqual(['NESTED']);
  });

  it('does not take Object.prototype names from a plain env', () => {
    const env = { A: 'a' };
    const own: Lookup = (name) => {
      const value: unknown = Object.getOwnPropertyDescriptor(env, name)?.value;
      return value;
    };
    expect(interpolate('${constructor}', own).issues).toEqual([
      { kind: 'missing', name: 'constructor' },
    ]);
  });
});

describe('placeholder scanning', () => {
  it('finds names, each once', () => {
    expect(placeholderNames('${A}/${B}/${A}/$${C}')).toEqual(['A', 'B']);
  });

  it('tells a placeholder from an escaped one', () => {
    expect(hasPlaceholders('$${A}')).toBe(false);
    expect(hasPlaceholders('${A}')).toBe(true);
    expect(hasPlaceholders('${')).toBe(true);
    expect(hasPlaceholders('$MSG')).toBe(false);
  });

  it('shortens a long malformed placeholder', () => {
    const [bad] = malformedPlaceholders(`\${${'x'.repeat(100)}`);
    expect(bad?.length).toBeLessThan(50);
  });
});
