import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  createLogger,
  setLogRedactor,
  type Fetcher,
  type MonitorTarget,
  type VpcBinding,
  type WorkerConfig,
} from '@flarewatch/shared';
import type { Env } from '../src/env';
import Worker, { runChecks } from '../src/index';
import { redactCheck, resolveConfigEnv, workerConfigFor } from '../src/config-env';
import { createNotifier } from '../src/notifications/webhook';
import { createHub, hubNamespace } from './helpers/hub';
import { createWorkerDeps } from './helpers/worker-deps';

// Stand-ins for a deployment's private details. None of them may reach a public surface.
const LEXI_IP = '10.20.30.40';
const DISCORD = 'https://discord.com/api/webhooks/123/very-secret-discord-token';
const API_TOKEN = 'tok_"quoted"/and?&=special';

const sonarr: MonitorTarget = {
  id: 'sonarr',
  name: 'Sonarr',
  method: 'GET',
  target: 'http://${LEXI_IP}:8989/ping',
  checkProxy: 'vpc',
  checkEveryMinutes: 1,
  timeout: 48000,
  expectedCodes: [200],
  responseJsonPath: '$.status',
  responseJsonValue: 'OK',
  downAfterChecks: 1,
  link: false,
};

const userConfig: WorkerConfig = {
  monitors: [sonarr],
  notification: { webhook: [{ url: '${DISCORD_WEBHOOK_URL}', template: 'discord' }] },
};

function envWith(vars: Record<string, string>, extra: Partial<Env> = {}): Env {
  return { ...vars, ...extra };
}

afterEach(() => {
  setLogRedactor(undefined);
  vi.restoreAllMocks();
});

describe('resolveConfigEnv', () => {
  it('returns a config without placeholders as it is', () => {
    const config: WorkerConfig = {
      monitors: [{ id: 'a', name: 'A', method: 'GET', target: 'https://a.example.com' }],
      notification: { webhook: { url: 'https://hooks.example.com' } },
    };
    const resolved = resolveConfigEnv(config, envWith({}));
    expect(resolved.config).toBe(config);
    expect(resolved.monitorErrors.size).toBe(0);
    expect(resolved.problems).toEqual([]);
  });

  it('resolves monitors and alert channels from vars and secrets, leaving the config as it was', () => {
    const before = structuredClone(userConfig);
    const { config, monitorErrors } = resolveConfigEnv(
      userConfig,
      envWith({ LEXI_IP, DISCORD_WEBHOOK_URL: DISCORD }),
    );
    expect(monitorErrors.size).toBe(0);
    expect(config.monitors[0]).toEqual({ ...sonarr, target: `http://${LEXI_IP}:8989/ping` });
    expect(config.notification?.webhook).toEqual([{ url: DISCORD, template: 'discord' }]);
    expect(userConfig).toEqual(before);
  });

  it('resolves headers, bodies and places, keeping numbers as numbers', () => {
    const monitor: MonitorTarget = {
      id: 'api',
      name: 'API',
      method: 'POST',
      target: '${PROTOCOL}://${HOST}:${PORT}/health',
      headers: { Authorization: 'Bearer ${API_TOKEN}', 'X-Retries': 3 },
      body: '{"host":"${HOST}"}',
      checkProxy: '${PROXY}',
    };
    const { config, monitorErrors } = resolveConfigEnv(
      { monitors: [monitor] },
      envWith({
        PROTOCOL: 'https',
        HOST: 'api.internal.example',
        PORT: '8443',
        API_TOKEN,
        PROXY: 'https://proxy.example.com/check',
      }),
    );
    expect(monitorErrors.size).toBe(0);
    expect(config.monitors[0]).toEqual({
      ...monitor,
      target: 'https://api.internal.example:8443/health',
      headers: { Authorization: `Bearer ${API_TOKEN}`, 'X-Retries': 3 },
      body: '{"host":"api.internal.example"}',
      checkProxy: 'https://proxy.example.com/check',
    });
  });

  it('does not check a monitor whose variable is missing, and names only the variable', () => {
    const { config, monitorErrors, problems } = resolveConfigEnv(
      userConfig,
      envWith({ DISCORD_WEBHOOK_URL: DISCORD }),
    );
    expect(monitorErrors.get('sonarr')).toBe('environment variable LEXI_IP is not set');
    expect(config.monitors[0]).toBe(sonarr);
    expect(problems.join('\n')).not.toContain(DISCORD);
  });

  it('refuses an empty variable rather than check http://:8989/ping', () => {
    expect(
      resolveConfigEnv(userConfig, envWith({ LEXI_IP: '', DISCORD_WEBHOOK_URL: DISCORD }))
        .monitorErrors,
    ).toEqual(new Map([['sonarr', 'environment variable LEXI_IP is empty']]));
  });

  it('refuses a binding in place of text', () => {
    const vpc: VpcBinding = { fetch: vi.fn(), connect: vi.fn() };
    const { monitorErrors } = resolveConfigEnv(
      { monitors: [{ ...sonarr, target: 'http://${VPC}/' }] },
      envWith({}, { VPC: vpc }),
    );
    expect(monitorErrors.get('sonarr')).toBe('VPC is a binding, not a text variable or secret');
  });

  it.each([
    ['a value that is not a URL', 'not a url'],
    ['credentials in the URL', 'user:hunter2@10.0.0.1'],
  ])('validates the resolved monitor: %s', (_label, value) => {
    const { monitorErrors } = resolveConfigEnv(
      { monitors: [{ ...sonarr, target: 'http://${HOST}/' }] },
      envWith({ HOST: value }),
    );
    const error = monitorErrors.get('sonarr') ?? '';
    expect(error).toMatch(/^invalid once its placeholders resolve: /);
    expect(error).not.toContain('hunter2');
  });

  it('validates a whole-value target', () => {
    const { monitorErrors } = resolveConfigEnv(
      { monitors: [{ ...sonarr, target: '${SONARR_URL}' }] },
      envWith({ SONARR_URL: 'ftp://files.example.com' }),
    );
    expect(monitorErrors.get('sonarr')).toBe(
      'invalid once its placeholders resolve: GET target must be an http(s) URL',
    );
  });

  it('drops an alert channel that does not resolve and keeps the others', () => {
    const { config, problems } = resolveConfigEnv(
      {
        monitors: [sonarr],
        notification: {
          webhook: [
            { url: '${DISCORD_WEBHOOK_URL}', template: 'discord' },
            { url: 'https://hooks.example.com' },
            { url: '${BAD_URL}' },
          ],
          email: { from: '${FROM}', to: 'ops@example.com' },
        },
      },
      envWith({ LEXI_IP, BAD_URL: 'javascript:alert(1)' }),
    );
    expect(config.notification?.webhook).toEqual([{ url: 'https://hooks.example.com' }]);
    expect(config.notification).not.toHaveProperty('email');
    expect(problems).toEqual([
      'notification.webhook 1 is skipped: environment variable DISCORD_WEBHOOK_URL is not set',
      'notification.webhook 3 is skipped: invalid once its placeholders resolve: Invalid input',
      'notification.email 1 is skipped: environment variable FROM is not set',
    ]);
  });

  it('keeps an issue CI already reports to itself', () => {
    // dependsOn names no monitor: configIssues fails CI for it, and the Worker keeps checking.
    const { monitorErrors } = resolveConfigEnv(
      {
        monitors: [
          sonarr,
          { id: 'b', name: 'B', method: 'GET', target: 'https://b.example', dependsOn: ['x'] },
        ],
      },
      envWith({ LEXI_IP }),
    );
    expect(monitorErrors.size).toBe(0);
  });

  it('masks resolved values in text, escaped forms included, but not short ones', () => {
    const { redact } = resolveConfigEnv(
      {
        monitors: [
          {
            ...sonarr,
            target: 'http://${LEXI_IP}:${PORT}/ping',
            headers: { Authorization: '${API_TOKEN}' },
          },
        ],
      },
      envWith({ LEXI_IP, PORT: '89', API_TOKEN }),
    );
    expect(redact(`connect to ${LEXI_IP}:89 failed`)).toBe('connect to ${LEXI_IP}:89 failed');
    expect(redact(encodeURIComponent(API_TOKEN))).toBe('${API_TOKEN}');
    expect(redact(JSON.stringify({ token: API_TOKEN }))).toBe('{"token":"${API_TOKEN}"}');
  });

  it('caches per env, and resolves again when the config changes', () => {
    const env = envWith({ LEXI_IP, DISCORD_WEBHOOK_URL: DISCORD });
    const config: WorkerConfig = { ...userConfig };
    const first = workerConfigFor(config, env);
    expect(workerConfigFor(config, env)).toBe(first);
    config.monitors = [{ ...sonarr, id: 'other' }];
    expect(workerConfigFor(config, env)).not.toBe(first);
  });
});

describe('redactCheck', () => {
  it('masks errors and warnings, leaving a clean check as it is', () => {
    const redact = (text: string) => text.replaceAll(LEXI_IP, '${LEXI_IP}');
    const clean = { location: 'HEL', result: { ok: true as const, latency: 1 } };
    expect(redactCheck(clean, redact)).toBe(clean);
    expect(
      redactCheck(
        { location: 'HEL', result: { ok: false, error: `refused by ${LEXI_IP}` } },
        redact,
      ).result,
    ).toEqual({ ok: false, error: 'refused by ${LEXI_IP}' });
  });
});

describe('runChecks with placeholders', () => {
  let logs: string[];

  beforeEach(() => {
    logs = [];
    for (const level of ['info', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation((line: unknown) => {
        logs.push(String(line));
      });
    }
  });

  function deployment(vars: Record<string, string>, config: WorkerConfig = userConfig) {
    const { hub } = createHub();
    const sent: { url: string; body: string }[] = [];
    const fetcher = vi.fn<Fetcher>(async (url, init) => {
      sent.push({ url, body: typeof init?.body === 'string' ? init.body : '' });
      return new Response(null, { status: 204 });
    });
    // The tunnel fails with the address in its message, as a real network error might.
    const vpcFetch = vi.fn(async (input: string | URL | Request) => {
      throw new Error(
        `Network connection lost to ${input instanceof Request ? input.url : input.toString()}`,
      );
    });
    const env: Env = {
      ...vars,
      MONITOR_HUB: hubNamespace(hub),
      VPC: { fetch: vpcFetch, connect: vi.fn() },
    };
    const deps = {
      ...createWorkerDeps(config, { fetcher, location: 'SFO' }),
      createNotifier: (webhooks: Parameters<typeof createNotifier>[0]) =>
        createNotifier(webhooks, fetcher),
    };
    return { hub, env, deps, sent, vpcFetch };
  }

  it('checks the resolved private target through the VPC binding', async () => {
    const d = deployment({ LEXI_IP, DISCORD_WEBHOOK_URL: DISCORD });
    await runChecks(d.env, d.deps);
    expect(d.vpcFetch).toHaveBeenCalledWith(`http://${LEXI_IP}:8989/ping`, expect.anything());
  });

  it('alerts through the resolved webhook, and no surface holds a resolved value', async () => {
    const d = deployment({ LEXI_IP, DISCORD_WEBHOOK_URL: DISCORD });
    await runChecks(d.env, d.deps);

    expect(d.sent.map(({ url }) => url)).toEqual([expect.stringContaining(DISCORD)]);
    const [alert] = d.sent;
    expect(alert?.body).toContain('Sonarr');
    expect(alert?.body).toContain('http://${LEXI_IP}:8989/ping');
    expect(alert?.body).not.toContain(LEXI_IP);

    const stored = JSON.stringify(d.hub.view());
    expect(stored).toContain('${LEXI_IP}');
    expect(stored).not.toContain(LEXI_IP);
    // The dashboard's check history keeps the failure reason, masked like the incident's.
    const [failed] = d.hub.view().monitors.sonarr?.checks ?? [];
    expect(failed?.ok).toBe(false);
    expect(failed?.error).toContain('${LEXI_IP}');

    const logged = logs.join('\n');
    expect(logged).not.toContain(LEXI_IP);
    expect(logged).not.toContain('very-secret-discord-token');
  });

  it('masks resolved values in any later log line', async () => {
    const d = deployment({ LEXI_IP, DISCORD_WEBHOOK_URL: DISCORD });
    await runChecks(d.env, d.deps);
    createLogger('Test').error('oops', { url: DISCORD });
    expect(logs[logs.length - 1]).toContain('${DISCORD_WEBHOOK_URL}');
    expect(logs[logs.length - 1]).not.toContain('very-secret-discord-token');
  });

  it('records a monitor whose variable is missing as down, without checking it', async () => {
    const d = deployment({ DISCORD_WEBHOOK_URL: DISCORD });
    await runChecks(d.env, d.deps);

    expect(d.vpcFetch).not.toHaveBeenCalled();
    expect(d.hub.view().monitors.sonarr?.incidents[0]?.error).toEqual([
      'Config error: environment variable LEXI_IP is not set',
    ]);
    expect(logs.join('\n')).toContain('monitor \\"sonarr\\" is not checked');
  });

  it('keeps alerting through FLAREWATCH_WEBHOOKS next to a resolved webhook', async () => {
    const d = deployment({
      LEXI_IP,
      DISCORD_WEBHOOK_URL: DISCORD,
      FLAREWATCH_WEBHOOKS: JSON.stringify({ url: 'https://ops.example.com/hook' }),
    });
    await runChecks(d.env, d.deps);
    expect(d.sent.map(({ url }) => new URL(url).host).sort()).toEqual([
      'discord.com',
      'ops.example.com',
    ]);
  });

  it('answers check now with the resolved check, masked', async () => {
    const d = deployment({ LEXI_IP, DISCORD_WEBHOOK_URL: DISCORD });
    const response = await Worker.fetch(
      new Request('https://worker/check/sonarr', { method: 'POST' }),
      d.env,
      {} as ExecutionContext,
      d.deps,
    );
    const text = await response.text();
    expect(d.vpcFetch).toHaveBeenCalledWith(`http://${LEXI_IP}:8989/ping`, expect.anything());
    expect(text).toContain('${LEXI_IP}');
    expect(text).not.toContain(LEXI_IP);
  });

  it('answers check now with the config error when a variable is missing', async () => {
    const d = deployment({});
    const response = await Worker.fetch(
      new Request('https://worker/check/sonarr', { method: 'POST' }),
      d.env,
      {} as ExecutionContext,
      d.deps,
    );
    expect(await response.json()).toMatchObject({
      result: { ok: false, error: 'Config error: environment variable LEXI_IP is not set' },
    });
    expect(d.vpcFetch).not.toHaveBeenCalled();
  });
});
