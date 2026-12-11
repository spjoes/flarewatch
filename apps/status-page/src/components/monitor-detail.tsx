import type { ReactNode } from 'react';
import type { LatencySample } from '@flarewatch/shared';
import { UPTIME_DAYS } from '@/lib/constants';
import { Card } from '@/components/ui/card';
import { StatusBar } from '@/components/status-bar';
import { RunStrip } from '@/components/run-strip';
import { CheckNow } from '@/components/check-now';
import { CopyPingUrlButton } from '@/components/copy-ping-url-button';
import { LatencyChart } from '@/components/latency-chart';
import { MonitorSummary, PageTime, type MonitorViewProps } from '@/components/monitor-card';
import { getHeartbeatPingUrl } from '@/lib/heartbeat-ping-url';
import type { AdminMonitor } from '@/lib/public-view';
import type { HeartbeatView } from '@/lib/heartbeat';
import { deriveHeartbeat } from '@/lib/heartbeat';
import { formatCadence, formatDuration } from '@/lib/date';
import { cn } from '@/lib/utils';

interface DetailRow {
  label: string;
  value: ReactNode;
  valueClassName?: string;
  full?: boolean;
}

function activeHeartbeatRows(heartbeat: HeartbeatView): DetailRow[] {
  const { phase, startedSec, deadlineSec, lastDurationSec, nowSec } = heartbeat;

  const rows: DetailRow[] = [];

  if (phase === 'running') {
    if (startedSec !== undefined) {
      rows.push({
        label: 'Running for',
        value: formatDuration(Math.max(0, nowSec - startedSec) * 1000),
      });
    }
    if (deadlineSec !== undefined) {
      rows.push({ label: 'Must finish by', value: <PageTime sec={deadlineSec} /> });
    }
  } else if (phase === 'late') {
    if (lastDurationSec !== undefined) {
      rows.push({
        label: 'Duration',
        value: formatDuration(lastDurationSec * 1000),
      });
    }
    if (deadlineSec !== undefined) {
      rows.push({
        label: 'Grace ends',
        value: <PageTime sec={deadlineSec} />,
        valueClassName: 'text-status-degraded-text',
      });
    }
  }

  return rows;
}

function completedHeartbeatRows(heartbeat: HeartbeatView): DetailRow[] {
  const { phase, deadlineSec, nextDueSec, lastDurationSec, nowSec } = heartbeat;
  const isFail = heartbeat.lastResult === 'fail';
  const rows: DetailRow[] = [];
  if (phase === 'down' && isFail) {
    if (lastDurationSec !== undefined) {
      rows.push({
        label: 'Failed after',
        value: formatDuration(lastDurationSec * 1000),
        valueClassName: 'text-status-down-text',
      });
    }
    if (deadlineSec !== undefined) {
      rows.push({ label: 'Next due', value: <PageTime sec={deadlineSec} /> });
    }
  } else if (phase === 'down') {
    if (lastDurationSec !== undefined) {
      rows.push({
        label: 'Duration',
        value: formatDuration(lastDurationSec * 1000),
      });
    }
    if (deadlineSec !== undefined) {
      rows.push({
        label: 'Overdue by',
        value: formatDuration(Math.max(0, nowSec - deadlineSec) * 1000),
        valueClassName: 'text-status-down-text',
      });
    }
  } else if (phase === 'up') {
    if (lastDurationSec !== undefined) {
      rows.push({
        label: 'Duration',
        value: formatDuration(lastDurationSec * 1000),
      });
    }

    const dueSec = nextDueSec ?? deadlineSec;
    if (dueSec !== undefined) {
      rows.push({ label: 'Next due', value: <PageTime sec={dueSec} /> });
    }
  }

  return rows;
}

function HeartbeatBody({
  monitor,
  heartbeat,
}: {
  monitor: AdminMonitor;
  heartbeat: HeartbeatView;
}) {
  const { phase } = heartbeat;
  const rows =
    phase === 'running' || phase === 'late'
      ? activeHeartbeatRows(heartbeat)
      : completedHeartbeatRows(heartbeat);

  if (heartbeat.message) {
    rows.push({
      label: 'Reported',
      value: heartbeat.message,
      valueClassName: 'text-status-down-text wrap-break-word',
      full: true,
    });
  }

  const runCount = (heartbeat.runs ?? []).length;

  return (
    <>
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <h2 className="text-xs font-medium text-muted-foreground">
          {runCount === 0 ? 'Runs' : `Last ${runCount} ${runCount === 1 ? 'run' : 'runs'}`}
        </h2>
        {monitor.periodSeconds !== undefined && (
          <span className="text-xs text-muted-foreground">
            {monitor.graceSeconds
              ? `Every ${formatCadence(monitor.periodSeconds)}, ${formatCadence(monitor.graceSeconds)} grace`
              : `Every ${formatCadence(monitor.periodSeconds)}`}
          </span>
        )}
      </div>

      <RunStrip
        heartbeat={heartbeat}
        periodSeconds={monitor.periodSeconds}
        graceSeconds={monitor.graceSeconds}
      />

      {rows.length > 0 ? (
        <dl className="mt-2.5 flex flex-wrap items-baseline justify-between gap-x-5 gap-y-1.5 text-xs">
          {rows.map((row) => (
            <div
              key={row.label}
              className={cn('flex basis-full items-baseline gap-1.5', !row.full && 'sm:basis-auto')}
            >
              <dt className="text-muted-foreground">{row.label}</dt>
              <dd
                className={cn(
                  'text-foreground',
                  !row.full && 'font-medium tabular-nums',
                  row.valueClassName,
                )}
              >
                {row.value}
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        phase === 'pending' && (
          <p className="mt-2.5 text-xs text-muted-foreground">
            No run recorded yet. The first ping starts the schedule.
          </p>
        )
      )}
    </>
  );
}

export function MonitorDetail({
  monitor,
  state,
  maintenances,
  latency = [],
  nowMs,
  operator = false,
}: MonitorViewProps & { latency?: LatencySample[] }) {
  const heartbeat = deriveHeartbeat(monitor, state);

  return (
    <Card size="flush" className="@container">
      <div className="px-4 pt-4">
        <MonitorSummary
          monitor={monitor}
          state={state}
          maintenances={maintenances}
          nowMs={nowMs}
          operator={operator}
          detail
        />
        {operator && monitor.method === 'HEARTBEAT' && (
          <div className="mt-3 flex items-center gap-2 text-sm text-muted-foreground">
            <CopyPingUrlButton
              monitorId={monitor.id}
              monitorName={monitor.name}
              loadPingUrl={(id) => getHeartbeatPingUrl({ data: { id } })}
            />
            Ping URL for your job
          </div>
        )}
        {operator && monitor.method !== 'HEARTBEAT' && (
          <CheckNow key={monitor.id} monitorId={monitor.id} />
        )}
      </div>

      <div className="border-t border-border px-4 py-3">
        {heartbeat ? (
          <HeartbeatBody monitor={monitor} heartbeat={heartbeat} />
        ) : (
          <>
            <h2 className="mb-2 text-xs font-medium text-muted-foreground">
              {`Last ${UPTIME_DAYS} days`}
            </h2>
            <StatusBar monitorId={monitor.id} monitorName={monitor.name} state={state} />
            {!monitor.hideLatencyChart && (
              <div className="mt-4">
                <h2 className="mb-2 text-xs font-medium text-muted-foreground">
                  Response times (ms)
                </h2>
                <LatencyChart samples={latency} />
              </div>
            )}
          </>
        )}
      </div>
    </Card>
  );
}
