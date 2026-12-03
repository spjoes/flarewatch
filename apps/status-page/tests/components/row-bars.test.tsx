// @vitest-environment jsdom

import { act } from 'react';
import { renderToString } from 'react-dom/server';
import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it } from 'vite-plus/test';
import { CHECK_HISTORY, type CheckSample, type StatusView } from '@flarewatch/shared';
import type { AdminMonitor } from '@/lib/public-view';
import { RowBars, barsSummary, checkDetail } from '@/components/row-bars';
import { MonitorRow } from '@/components/monitor-card';
import { renderWithProviders, withProviders } from '../helpers/render';

const T0 = Date.parse('2026-12-02T21:00:00Z') / 1000;
const MINUTE = 60;

const passed = (i: number, ping = 100 + i): CheckSample => ({
  time: T0 + i * MINUTE,
  ok: true,
  ping,
});
const failed = (i: number, error = 'HTTP 503', ping = 0): CheckSample => ({
  time: T0 + i * MINUTE,
  ok: false,
  ping,
  error,
});

const cellsOf = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('[data-slot="row-bars"] > *'));

const hover = async (cell: Element) => {
  await act(async () => {
    fireEvent.pointerOver(cell, { pointerType: 'mouse' });
  });
};

describe('RowBars for a check monitor', () => {
  it('shows one cell per check, oldest on the left, and grey blanks for the rest', () => {
    const checks = [passed(0), failed(1), passed(2)];
    const { container } = renderWithProviders(
      <RowBars monitorId="api" checks={checks} heartbeat={null} />,
    );

    const cells = cellsOf(container);
    expect(cells).toHaveLength(CHECK_HISTORY);
    expect(cells.every((cell) => cell.tagName === 'SPAN')).toBe(true);
    const blanks = cells.slice(0, -3);
    expect(blanks.every((cell) => cell.className.includes('bg-status-unknown-bg'))).toBe(true);
    expect(blanks.every((cell) => !cell.hasAttribute('data-check'))).toBe(true);
    const filled = cells.slice(-3);
    expect(filled.map((cell) => cell.getAttribute('data-check'))).toEqual(['0', '1', '2']);
    expect(
      filled.map((cell) => cell.className.match(/bg-status-(operational|down)\b/)?.[1]),
    ).toEqual(['operational', 'down', 'operational']);
  });

  it('shows only the latest CHECK_HISTORY checks', async () => {
    const checks = Array.from({ length: CHECK_HISTORY + 5 }, (_, i) => passed(i));
    const { container } = renderWithProviders(
      <RowBars monitorId="api" checks={checks} heartbeat={null} />,
    );
    const cells = cellsOf(container);
    expect(cells).toHaveLength(CHECK_HISTORY);
    await hover(cells[0]!);
    expect(await screen.findByText('105 ms')).toBeTruthy();
    await hover(cells[cells.length - 1]!);
    expect(await screen.findByText(`${100 + CHECK_HISTORY + 4} ms`)).toBeTruthy();
  });

  it('shows all grey and no made-up checks before the first check is recorded', () => {
    const { container } = renderWithProviders(
      <RowBars monitorId="api" checks={[]} heartbeat={null} />,
    );
    const cells = cellsOf(container);
    expect(cells).toHaveLength(CHECK_HISTORY);
    expect(cells.every((cell) => cell.className.includes('bg-status-unknown-bg'))).toBe(true);
    expect(container.querySelectorAll('[data-check]')).toHaveLength(0);
  });

  it('hides all but the newest 30 cells on a narrow row, with one rule on the strip', () => {
    const checks = Array.from({ length: CHECK_HISTORY }, (_, i) => passed(i));
    const { container } = renderWithProviders(
      <RowBars monitorId="api" checks={checks} heartbeat={null} />,
    );
    const strip = container.querySelector('[data-slot="row-bars"]');
    expect(strip?.className).toContain('@max-[641px]:*:nth-last-[n+31]:hidden');
    // The cells carry their colour and nothing they all share.
    expect(cellsOf(container).every((cell) => cell.className === 'bg-status-operational')).toBe(
      true,
    );
  });

  it('links to the monitor page without a tab stop or anything to read aloud', () => {
    const { container } = renderWithProviders(
      <RowBars monitorId="api" checks={[passed(0), failed(1)]} heartbeat={null} />,
    );
    const strip = container.querySelector<HTMLElement>('[data-slot="row-bars"]');
    // A real link, so a click opens the page even before the page hydrates.
    expect(strip?.tagName).toBe('A');
    expect(strip?.getAttribute('href')).toBe('/monitors/api');
    expect(strip?.tabIndex).toBe(-1);
    expect(strip?.getAttribute('aria-hidden')).toBe('true');
    expect(container.querySelectorAll('button, [tabindex="0"]')).toHaveLength(0);
  });

  it('shows the time, status, latency and reason of the check under the pointer', async () => {
    const { container } = renderWithProviders(
      <RowBars
        monitorId="api"
        checks={[passed(0, 120), failed(1, 'Connection refused', 48)]}
        heartbeat={null}
      />,
    );
    await hover(container.querySelector('[data-check="1"]')!);
    expect(await screen.findByText('Connection refused')).toBeTruthy();
    expect(screen.getByText('48 ms')).toBeTruthy();
    expect(screen.getByText(/^Down · Dec 2, 2026 21:01:00 /)).toBeTruthy();

    await hover(container.querySelector('[data-check="0"]')!);
    expect(await screen.findByText('120 ms')).toBeTruthy();
    expect(screen.queryByText('Connection refused')).toBeNull();
  });

  it('shows nothing over a blank', async () => {
    const { container } = renderWithProviders(
      <RowBars monitorId="api" checks={[failed(1, 'Connection refused')]} heartbeat={null} />,
    );
    await hover(container.querySelector('[data-blank]')!);
    expect(screen.queryByText('Connection refused')).toBeNull();
  });
});

describe('checkDetail', () => {
  it('gives the status and the time to the second, then latency, then the reason', () => {
    expect(checkDetail({ time: T0 + 7, ok: true, ping: 183 })).toEqual([
      expect.stringMatching(/^Up · Dec 2, 2026 21:00:07 \S+$/),
      '183 ms',
    ]);
    expect(checkDetail(failed(0, 'Timeout after 48000ms', 48000))).toEqual([
      expect.stringMatching(/^Down · /),
      '48000 ms',
      'Timeout after 48000ms',
    ]);
  });

  it('says there was no response rather than 0 ms', () => {
    expect(checkDetail(failed(0, 'DNS lookup failed'))[1]).toBe('No response');
  });

  it('renders the same strip on the server every time', () => {
    const ui = <RowBars monitorId="api" checks={[passed(0), failed(1)]} heartbeat={null} />;
    expect(renderToString(withProviders(ui))).toBe(renderToString(withProviders(ui)));
  });
});

describe('barsSummary for a check monitor', () => {
  it('counts the failed checks the strip shows', () => {
    expect(barsSummary([], null)).toBe('no checks recorded yet');
    expect(barsSummary([passed(0)], null)).toBe('all of the last 1 check passed');
    expect(barsSummary([passed(0), failed(1), passed(2)], null)).toBe(
      '1 of the last 3 checks failed',
    );
  });
});

describe('MonitorRow', () => {
  const api: AdminMonitor = { id: 'api', name: 'API', method: 'GET' };
  const state = (checks?: CheckSample[]): StatusView => ({
    lastUpdate: T0 + 10 * MINUTE,
    monitors: {
      api: {
        status: 'up',
        startedAt: T0 - 30 * 86_400,
        incidents: [{ start: [T0 - 86_400], end: T0 - 86_400 + 3600, error: ['HTTP 500'] }],
        ...(checks && { checks }),
      },
    },
  });

  it('labels the row link with the check summary and keeps the 90-day uptime', () => {
    renderWithProviders(
      <MonitorRow
        monitor={api}
        state={state([passed(0), failed(1), passed(2)])}
        maintenances={[]}
        nowMs={(T0 + 10 * MINUTE) * 1000}
      />,
    );
    expect(screen.getByRole('link', { name: /, 1 of the last 3 checks failed$/ })).toBeTruthy();
    // One hour down in 30 days, as before: the strip changed, the uptime did not.
    expect(screen.getByText('99.86%')).toBeTruthy();
  });
});
