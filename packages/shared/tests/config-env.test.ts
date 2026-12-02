import { describe, expect, it } from 'vite-plus/test';
import { configIssues, resolvedConfigIssues } from '../src/config';
import { configVariableNames } from '../src/config-env';
import type { PullMonitor, WorkerConfig } from '../src/types';

const sonarr: PullMonitor = {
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
  downAfterChecks: 3,
  link: false,
};

describe('configIssues with ${NAME} placeholders', () => {
  it('accepts the example from the docs without any variable set', () => {
    const config: WorkerConfig = {
      monitors: [sonarr],
      notification: { webhook: [{ url: '${DISCORD_WEBHOOK_URL}', template: 'discord' }] },
    };
    expect(configIssues(config)).toEqual([]);
  });

  it.each([
    ['a whole URL target', { target: '${SONARR_URL}' }],
    ['a URL built from parts', { target: '${PROTOCOL}://${HOST}:${PORT}/health' }],
    ['a header', { headers: { Authorization: 'Bearer ${API_TOKEN}' } }],
    ['a body', { method: 'POST', body: '{"key":"${KEY}"}' }],
    ['a proxy', { checkProxy: '${PROXY_URL}' }],
    ['a confirmation place', { confirmVia: ['${PROXY_URL}', 'globalping://token'] }],
    ['an expected header value', { responseHeaderEquals: { 'x-node': '${NODE}' } }],
  ])('accepts a placeholder in %s', (_label, overrides) => {
    expect(configIssues({ monitors: [{ ...sonarr, ...overrides }] })).toEqual([]);
  });

  it.each([
    ['TCP_PING', '${HOST}:${PORT}'],
    ['DNS', '${HOST}'],
    ['DOMAIN', '${DOMAIN}'],
  ])('accepts a placeholder target for %s', (method, target) => {
    expect(configIssues({ monitors: [{ id: 'x', name: 'X', method, target }] })).toEqual([]);
  });

  it('accepts placeholders in every alert channel field that resolves', () => {
    expect(
      configIssues({
        monitors: [sonarr],
        notification: {
          webhook: {
            url: 'https://ntfy.example.com/${TOPIC}',
            headers: { Authorization: 'Bearer ${NTFY_TOKEN}' },
            payload: { text: '$MSG', token: '${TOKEN}' },
          },
          email: { from: '${ALERT_FROM}', to: '${ALERT_TO}' },
        },
      }),
    ).toEqual([]);
  });

  it('still checks the fields that hold no placeholder', () => {
    const issues = configIssues({ monitors: [{ ...sonarr, timeout: 0, expectedCodes: [] }] });
    expect(issues.join('\n')).toContain('timeout');
    expect(issues.join('\n')).toContain('expectedCodes');
  });

  it('still compares places: the same placeholder twice is a duplicate', () => {
    expect(
      configIssues({ monitors: [{ ...sonarr, checkProxy: '${P}', confirmVia: '${P}' }] }),
    ).toContain('monitor "sonarr": confirmVia must be another place than checkProxy');
  });

  it('reports a malformed placeholder where placeholders resolve', () => {
    expect(configIssues({ monitors: [{ ...sonarr, target: 'http://${LEXI IP}/' }] })).toEqual([
      expect.stringContaining('monitor "sonarr": target has malformed placeholder "${LEXI IP}"'),
    ]);
    expect(configIssues({ monitors: [{ ...sonarr, target: 'http://${LEXI_IP/' }] })).toEqual([
      expect.stringContaining('malformed placeholder'),
    ]);
  });

  it.each([
    ['name', { name: '${NAME}' }],
    ['id', { id: '${ID}' }],
    ['link', { link: 'https://${HOST}/' }],
    ['tooltip', { tooltip: 'on ${HOST}' }],
  ])('refuses a placeholder in %s, which the status page shows', (field, overrides) => {
    const issues = configIssues({ monitors: [{ ...sonarr, ...overrides }] });
    expect(issues.join('\n')).toMatch(new RegExp(`${field} cannot use \\$\\{`));
  });

  it('refuses a placeholder in a heartbeat, in routing and in page config', () => {
    const issues = configIssues({
      monitors: [
        sonarr,
        { id: 'job', name: 'Job', method: 'HEARTBEAT', periodSeconds: 60, graceSeconds: 0 },
      ],
      notification: { webhook: { url: 'https://hooks.example.com', monitors: ['${ID}'] } },
      statusPage: { title: '${TITLE}' },
    });
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.stringContaining('notification.webhook: monitors cannot use ${ID}'),
        expect.stringContaining('config: statusPage cannot use ${TITLE}'),
      ]),
    );
  });

  it('takes an escaped $${ as literal text anywhere', () => {
    expect(
      configIssues({ monitors: [{ ...sonarr, tooltip: 'Costs $${5}', body: '$${x}' }] }),
    ).toEqual([]);
  });
});

describe('resolvedConfigIssues', () => {
  it('checks a resolved value strictly and gives where it is', () => {
    expect(resolvedConfigIssues({ monitors: [{ ...sonarr, target: 'not a url' }] })).toEqual([
      { path: ['monitors', 0], message: 'GET target must be an http(s) URL' },
    ]);
  });

  it('takes a resolved value that looks like a placeholder as text', () => {
    expect(
      resolvedConfigIssues({
        monitors: [{ ...sonarr, headers: { Authorization: 'Bearer ${not-a-name' } }],
      }),
    ).toEqual([]);
  });
});

describe('configVariableNames', () => {
  it('lists the names that resolve, sorted, each once', () => {
    expect(
      configVariableNames({
        monitors: [
          { ...sonarr, headers: { a: '${TOKEN}', b: '${LEXI_IP}' }, tooltip: '${IGNORED}' },
        ],
        notification: { webhook: [{ url: '${DISCORD_WEBHOOK_URL}' }], email: { to: '${TO}' } },
      }),
    ).toEqual(['DISCORD_WEBHOOK_URL', 'LEXI_IP', 'TO', 'TOKEN']);
  });

  it('is empty for a config without placeholders', () => {
    expect(configVariableNames({ monitors: [{ ...sonarr, target: 'http://10.0.0.1/' }] })).toEqual(
      [],
    );
  });
});
