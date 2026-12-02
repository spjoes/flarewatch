import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  NOTIFICATION_TEMPLATES,
  setLogRedactor,
  type Fetcher,
  type Monitor,
  type MonitorTarget,
  type NotificationTemplate,
  type WorkerConfig,
} from '@flarewatch/shared';
import { createHeartbeat, createMonitor } from '@flarewatch/shared/testing/monitors';
import { getTemplate } from '../../src/notifications/templates';
import {
  buildTemplateContext,
  createNotifier,
  formatNotificationMessage,
  summaryContext,
  WebhookNotifier,
  type NotificationContext,
} from '../../src/notifications/webhook';
import { sendAlertEmail, type AlertEmailMessage } from '../../src/notifications/email';
import { runChecks } from '../../src/index';
import type { Env } from '../../src/env';
import { notificationContext } from '../helpers/notification-context';
import { createHub, hubNamespace } from '../helpers/hub';
import { createWorkerDeps } from '../helpers/worker-deps';

// Every part of it is distinctive, so any trace of it in a message shows.
const TARGET = 'https://secret-host.example.net:8443/private-path?token=hidden-token';
const TRACES = ['secret-host', 'private-path', 'hidden-token'];

const hidden = createMonitor({ target: TARGET, hideAlertTarget: true });
const shown = createMonitor({ target: TARGET });

/** Every alert a monitor sends, as the Worker builds them. */
function alerts(monitor: Monitor): [string, NotificationContext][] {
  return [
    ['first down', notificationContext({ monitor })],
    ['still down', notificationContext({ monitor, downtimeSeconds: 300, currentTime: 1300 })],
    ['error change', notificationContext({ monitor, kind: 'error', downtimeSeconds: 120 })],
    ['reminder', notificationContext({ monitor, kind: 'reminder', reminder: 2 })],
    ['recovery', notificationContext({ monitor, kind: 'recovered', downtimeSeconds: 600 })],
    ['expiry warning', notificationContext({ monitor, kind: 'expiry', reason: 'Expires soon' })],
    [
      'summary',
      summaryContext([
        notificationContext({ monitor }),
        notificationContext({ monitor, kind: 'recovered' }),
      ]),
    ],
  ];
}

/** Everything a template sends: URL, headers and body, decoded so a form body reads as text. */
function sent(template: NotificationTemplate, ctx: NotificationContext): string {
  const output = getTemplate(template)(
    buildTemplateContext(ctx, {
      url: 'https://hooks.example.com/webhook',
      options: { token: 't', user: 'u', from: 'a@example.com', to: 'b@example.com' },
    }),
  );
  const text = [output.url ?? '', JSON.stringify(output.headers), output.body].join('\n');
  try {
    return decodeURIComponent(text.replaceAll('+', ' '));
  } catch {
    return text;
  }
}

const leaks = (text: string) => TRACES.filter((trace) => text.includes(trace));

describe('hideAlertTarget', () => {
  describe.each(NOTIFICATION_TEMPLATES)('the %s template', (template) => {
    it.each(alerts(hidden))('leaves the target out of a %s', (_kind, ctx) => {
      expect(leaks(sent(template, ctx))).toEqual([]);
    });

    it.each(alerts(hidden))('leaves no empty target line or footer in a %s', (_kind, ctx) => {
      const text = sent(template, ctx);
      // A footer or line left with nothing in it, raw or escaped inside JSON.
      expect(text).not.toMatch(/"\s*•|\\n"|\\n\s*•|\n\s*•|\n$|\n&/);
    });
  });

  it('removes the whole Discord Target field', () => {
    const fields = (monitor: Monitor) => {
      const body: unknown = JSON.parse(
        getTemplate('discord')(buildTemplateContext(notificationContext({ monitor }))).body,
      );
      return JSON.stringify(body).includes('"name":"Target"');
    };
    expect(fields(shown)).toBe(true);
    expect(fields(hidden)).toBe(false);
  });

  it('still shows the target by default, so existing configs alert as before', () => {
    const showing = NOTIFICATION_TEMPLATES.filter(
      (template) => leaks(sent(template, notificationContext({ monitor: shown }))).length > 0,
    );
    expect(showing).toEqual([
      'slack',
      'discord',
      'telegram',
      'ntfy',
      'teams',
      'googlechat',
      'matrix',
      'pushover',
      'gotify',
      'zulip',
      'resend',
      'mattermost',
      'rocketchat',
    ]);
  });

  it('hides a heartbeat link, which its alerts show in place of a target', () => {
    const job = createHeartbeat({ link: TARGET, hideAlertTarget: true });
    expect(buildTemplateContext(notificationContext({ monitor: job })).targetUrl).toBe('');
    expect(
      buildTemplateContext(notificationContext({ monitor: { ...job, hideAlertTarget: false } }))
        .targetUrl,
    ).toBe(TARGET.replace(/^https:\/\//, 'https://'));
  });

  it('has nothing to hide in the $MSG text of a custom payload', async () => {
    for (const [, ctx] of alerts(shown)) expect(leaks(formatNotificationMessage(ctx))).toEqual([]);

    const fetcher = vi.fn<Fetcher>(async () => new Response('ok'));
    const notifier = new WebhookNotifier(
      [
        { url: 'https://hooks.example.com/json', payload: { text: '$MSG', list: ['$MSG'] } },
        { url: 'https://hooks.example.com/form', payloadType: 'param', payload: { m: '$MSG' } },
      ],
      fetcher,
    );
    const ctx = notificationContext({ monitor: hidden });
    await notifier.send(ctx, formatNotificationMessage(ctx));

    const requests = fetcher.mock.calls.map(([url, init]) =>
      decodeURIComponent(`${url} ${typeof init?.body === 'string' ? init.body : ''}`),
    );
    expect(requests).toHaveLength(2);
    expect(requests.flatMap(leaks)).toEqual([]);
  });

  it('leaves the target out of Cloudflare Email alerts, single and summarized', async () => {
    const messages: AlertEmailMessage[] = [];
    const binding = {
      send: async (message: AlertEmailMessage) => {
        messages.push(message);
      },
    };
    const entry = { from: 'alerts@example.test', to: 'ops@example.test' };
    await sendAlertEmail(binding, entry, [notificationContext({ monitor: hidden })]);
    await sendAlertEmail(binding, entry, [
      notificationContext({ monitor: hidden }),
      notificationContext({ monitor: hidden, kind: 'recovered' }),
    ]);
    await sendAlertEmail(binding, entry, [notificationContext({ monitor: shown })]);

    const [single, summary, plain] = messages;
    expect(leaks(JSON.stringify([single, summary]))).toEqual([]);
    expect(single?.text.endsWith('\n')).toBe(false);
    expect(plain?.text).toContain('secret-host');
  });
});

describe('hideAlertTarget with ${NAME} placeholders', () => {
  const LEXI_IP = '10.20.30.40';

  afterEach(() => {
    setLogRedactor(undefined);
    vi.restoreAllMocks();
  });

  it('alerts with neither the placeholder nor its value, and still checks the target', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const monitor: MonitorTarget = {
      id: 'sonarr',
      name: 'Sonarr',
      method: 'GET',
      target: 'http://${LEXI_IP}:8989/ping',
      checkProxy: 'vpc',
      hideAlertTarget: true,
    };
    const config: WorkerConfig = {
      monitors: [monitor],
      notification: { webhook: { url: '${DISCORD_WEBHOOK_URL}', template: 'discord' } },
    };
    const { hub } = createHub();
    const sentBodies: string[] = [];
    const fetcher = vi.fn<Fetcher>(async (_url, init) => {
      sentBodies.push(typeof init?.body === 'string' ? init.body : '');
      return new Response(null, { status: 204 });
    });
    const vpcFetch = vi.fn(async () => new Response('down', { status: 503 }));
    const vars = { LEXI_IP, DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/x' };
    const env: Env = {
      ...vars,
      MONITOR_HUB: hubNamespace(hub),
      VPC: { fetch: vpcFetch, connect: vi.fn() },
    };

    await runChecks(env, {
      ...createWorkerDeps(config, { fetcher }),
      createNotifier: (webhooks) => createNotifier(webhooks, fetcher),
    });

    expect(vpcFetch).toHaveBeenCalledWith(`http://${LEXI_IP}:8989/ping`, expect.anything());
    expect(sentBodies).toHaveLength(1);
    expect(sentBodies[0]).toContain('Sonarr');
    expect(sentBodies[0]).not.toContain('LEXI_IP');
    expect(sentBodies[0]).not.toContain(LEXI_IP);
    expect(sentBodies[0]).not.toContain('"name":"Target"');
  });
});
