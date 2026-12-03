// @vitest-environment jsdom

import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vite-plus/test';
import type { AdminMonitor } from '@/lib/public-view';
import { renderWithProviders } from '../helpers/render';
import type { StatusView } from '@flarewatch/shared';

import { MonitorList } from '@/components/monitor-list';

const state: StatusView = { lastUpdate: 0, monitors: {} };

const heartbeatMonitors: AdminMonitor[] = [
  { id: 'job_a', name: 'Job A', method: 'HEARTBEAT', periodSeconds: 3600, graceSeconds: 60 },
  { id: 'job_b', name: 'Job B', method: 'HEARTBEAT', periodSeconds: 60, graceSeconds: 0 },
];

describe('MonitorList', () => {
  it('renders every card when the page has only heartbeats and no groups', () => {
    renderWithProviders(
      <MonitorList monitors={heartbeatMonitors} state={state} maintenances={[]} nowMs={0} />,
    );

    expect(screen.getByText('Job A')).toBeTruthy();
    expect(screen.getByText('Job B')).toBeTruthy();
    expect(screen.queryByText('Scheduled jobs')).toBeNull();
    expect(screen.queryByRole('group', { name: 'Filter monitors by kind' })).toBeNull();
  });

  it('counts only the checks a monitor has recorded in the row label, never made-up ones', () => {
    const lastUpdate = Date.parse('2025-01-15T12:00:00Z') / 1000;
    const startedAt = Date.parse('2024-12-23T12:00:00Z') / 1000;
    const outage = Date.parse('2025-01-10T08:00:00Z') / 1000;
    const young: StatusView = {
      lastUpdate,
      monitors: {
        quiet: {
          status: 'up',
          startedAt,
          incidents: [],
          checks: [
            { time: lastUpdate - 60, ok: true, ping: 40 },
            { time: lastUpdate, ok: true, ping: 42 },
          ],
        },
        flaky: {
          status: 'up',
          startedAt,
          incidents: [{ start: [outage], end: outage + 3600, error: ['HTTP 503'] }],
          checks: [
            { time: lastUpdate - 120, ok: true, ping: 40 },
            { time: lastUpdate - 60, ok: false, ping: 0, error: 'HTTP 503' },
            { time: lastUpdate, ok: true, ping: 42 },
          ],
        },
        // An outage in its incidents, but no recorded checks: the strip has nothing to sum up.
        fresh: {
          status: 'up',
          startedAt,
          incidents: [{ start: [outage], end: outage + 3600, error: ['HTTP 503'] }],
        },
      },
    };
    const monitors: AdminMonitor[] = [
      { id: 'quiet', name: 'Quiet', method: 'GET' },
      { id: 'flaky', name: 'Flaky', method: 'GET' },
      { id: 'fresh', name: 'Fresh', method: 'GET' },
    ];

    renderWithProviders(
      <MonitorList monitors={monitors} state={young} maintenances={[]} nowMs={lastUpdate * 1000} />,
    );

    expect(
      screen.getByRole('link', { name: /^Quiet, .*, all of the last 2 checks passed$/ }),
    ).toBeTruthy();
    expect(
      screen.getByRole('link', { name: /^Flaky, .*, 1 of the last 3 checks failed$/ }),
    ).toBeTruthy();
    expect(screen.getByRole('link', { name: /^Fresh, .*, no checks recorded yet$/ })).toBeTruthy();
  });
});
