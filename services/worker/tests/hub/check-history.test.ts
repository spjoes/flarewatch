import { describe, expect, it } from 'vite-plus/test';
import { CHECK_HISTORY, type HeartbeatMonitor, type MonitorTarget } from '@flarewatch/shared';
import { createMonitor } from '@flarewatch/shared/testing/monitors';
import {
  CHECK_ERROR_CHARS,
  CHECK_HISTORY_BYTES,
  checkErrorText,
  fitChecks,
} from '../../src/hub/monitor-hub';
import { check, down, up } from '../helpers/check-records';
import { createHub } from '../helpers/hub';

const T0 = Date.parse('2026-12-02T21:00:00Z') / 1000;
const MINUTE = 60;

const job: HeartbeatMonitor = {
  id: 'backup',
  name: 'Backup',
  method: 'HEARTBEAT',
  periodSeconds: 3600,
  graceSeconds: 60,
};

describe('check history', () => {
  it('records each check as it ran: time, outcome, latency and why it failed', () => {
    const { hub } = createHub();
    hub.record(T0, [check('api', up(120))]);
    hub.record(T0 + MINUTE, [check('api', down('HTTP 503'))]);
    hub.record(T0 + 2 * MINUTE, [check('api', { ok: false, error: 'Timeout', latency: 48000 })]);
    hub.record(T0 + 3 * MINUTE, [check('api', up(95))]);

    expect(hub.view().monitors.api?.checks).toEqual([
      { time: T0, ok: true, ping: 120 },
      { time: T0 + MINUTE, ok: false, ping: 0, error: 'HTTP 503' },
      { time: T0 + 2 * MINUTE, ok: false, ping: 48000, error: 'Timeout' },
      { time: T0 + 3 * MINUTE, ok: true, ping: 95 },
    ]);
  });

  it('keeps the latest CHECK_HISTORY checks, oldest first', () => {
    const { hub } = createHub();
    for (let i = 0; i < CHECK_HISTORY + 15; i++) {
      hub.record(T0 + i * MINUTE, [check('api', i % 10 === 0 ? down(`fail ${i}`) : up(i))]);
    }

    const checks = hub.view().monitors.api?.checks ?? [];
    expect(checks).toHaveLength(CHECK_HISTORY);
    expect(checks[0]?.time).toBe(T0 + 15 * MINUTE);
    expect(checks[checks.length - 1]?.time).toBe(T0 + (CHECK_HISTORY + 14) * MINUTE);
    expect(checks.filter((c) => !c.ok).map((c) => c.error)).toEqual([
      'fail 20',
      'fail 30',
      'fail 40',
      'fail 50',
      'fail 60',
      'fail 70',
    ]);
  });

  it('adds nothing for a run that skipped the monitor, so a gap stays a gap', () => {
    const { hub } = createHub();
    const skipped = { monitor: createMonitor({ id: 'slow', name: 'slow' }) };
    hub.record(T0, [check('slow', up(5))]);
    hub.record(T0 + MINUTE, [skipped]);
    hub.record(T0 + 2 * MINUTE, [skipped]);
    hub.record(T0 + 3 * MINUTE, [check('slow', up(6))]);

    expect(hub.view().monitors.slow?.checks?.map((c) => c.time)).toEqual([T0, T0 + 3 * MINUTE]);
  });

  it('records a pass turned into a failure by an expired certificate as the failure', () => {
    const { hub } = createHub();
    const monitor: MonitorTarget = createMonitor({ id: 'tls', name: 'tls', sslCheckEnabled: true });
    hub.record(T0, [
      {
        monitor,
        check: {
          location: 'HEL',
          result: {
            ok: true,
            latency: 40,
            ssl: { expiryDate: T0 - 1, daysUntilExpiry: 0 },
          },
        },
      },
    ]);

    expect(hub.view().monitors.tls?.checks).toEqual([
      { time: T0, ok: false, ping: 40, error: 'Certificate has expired' },
    ]);
  });

  it('keeps heartbeats out: their runs have their own history', () => {
    const { hub } = createHub();
    hub.record(T0, [check('api', up()), { monitor: job }]);

    const view = hub.view();
    expect(view.monitors.api?.checks).toHaveLength(1);
    expect(view.monitors.backup).toBeDefined();
    expect(view.monitors.backup).not.toHaveProperty('checks');
  });

  it('drops the history of a monitor that left the config', () => {
    const { hub, db } = createHub();
    hub.record(T0, [check('api', up()), check('old', up())]);
    hub.record(T0 + MINUTE, [check('api', up())]);

    const [meta] = db.prepare("SELECT checks FROM meta WHERE key = 'last_update'").all();
    expect(Object.keys(JSON.parse(String(meta?.checks)) as object)).toEqual(['api']);
  });

  it('shows no history from samples written before outcomes were recorded', () => {
    const { hub, db } = createHub();
    // Latency samples hold a latency and a location, not whether the check passed.
    db.exec(`INSERT INTO monitors (id, started_at) VALUES ('api', ${T0})`);
    db.prepare('INSERT INTO latency (hour, data) VALUES (?, ?)').run(
      Math.floor(T0 / 3600),
      JSON.stringify({ [T0]: { api: [80, 'HEL'] } }),
    );
    db.prepare("INSERT INTO meta (key, value, latest) VALUES ('last_update', ?, '{}')").run(
      String(T0),
    );

    expect(hub.view().monitors.api).not.toHaveProperty('checks');
  });

  it('starts empty and fills from the next run on a hub that had no history column', () => {
    const { hub } = createHub();
    expect(hub.view().monitors).toEqual({});
    hub.record(T0, [check('api', up(7))]);
    expect(hub.view().monitors.api?.checks).toEqual([{ time: T0, ok: true, ping: 7 }]);
  });
});

describe('checkErrorText', () => {
  it('keeps one line with no control characters', () => {
    expect(checkErrorText('Connection\nrefused\t by\u0000 peer  ')).toBe(
      'Connection refused by peer',
    );
  });

  it(`shortens to ${CHECK_ERROR_CHARS} characters, counting characters, not bytes`, () => {
    const text = checkErrorText('é'.repeat(500));
    expect(Array.from(text)).toHaveLength(CHECK_ERROR_CHARS);
    expect(text.endsWith('…')).toBe(true);
    expect(checkErrorText('short')).toBe('short');
  });
});

describe('fitChecks', () => {
  const longReason = '漢'.repeat(CHECK_ERROR_CHARS);
  const failing = (monitors: number) =>
    Object.fromEntries(
      Array.from({ length: monitors }, (_, m) => [
        `monitor-${m}`,
        Array.from({ length: CHECK_HISTORY }, (_, i): [number, 0, number, string] => [
          T0 + i * MINUTE,
          0,
          0,
          longReason,
        ]),
      ]),
    );
  const bytes = (json: string) => new TextEncoder().encode(json).byteLength;

  it('leaves an ordinary history as it is', () => {
    const checks = failing(5);
    expect(fitChecks(structuredClone(checks))).toBe(JSON.stringify(checks));
  });

  it('drops the oldest reasons first past its budget, keeping every check and outcome', () => {
    const checks = failing(60);
    expect(bytes(JSON.stringify(checks))).toBeGreaterThan(CHECK_HISTORY_BYTES);

    const fitted = JSON.parse(fitChecks(checks)) as Record<string, unknown[][]>;
    expect(bytes(JSON.stringify(fitted))).toBeLessThanOrEqual(CHECK_HISTORY_BYTES);
    const list = fitted['monitor-0'] ?? [];
    expect(list).toHaveLength(CHECK_HISTORY);
    expect(list.every((entry) => entry[1] === 0)).toBe(true);
    expect(list[0]).toHaveLength(3);
    expect(list[list.length - 1]).toEqual([T0 + (CHECK_HISTORY - 1) * MINUTE, 0, 0, longReason]);
  });

  it('then drops the oldest checks, so the row always fits', () => {
    const checks = Object.fromEntries(
      Array.from({ length: 1_000 }, (_, m) => [
        `m${m}`,
        Array.from({ length: CHECK_HISTORY }, (_, i): [number, 1, number] => [T0 + i, 1, 99_999]),
      ]),
    );
    const fitted = fitChecks(checks);
    expect(bytes(fitted)).toBeLessThanOrEqual(CHECK_HISTORY_BYTES);
    const list = (JSON.parse(fitted) as Record<string, unknown[][]>).m0 ?? [];
    expect(list.length).toBeGreaterThan(0);
    expect(list.length).toBeLessThan(CHECK_HISTORY);
    expect(list[list.length - 1]).toEqual([T0 + CHECK_HISTORY - 1, 1, 99_999]);
  });
});
