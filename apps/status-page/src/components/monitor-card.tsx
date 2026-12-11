import { formatPageTime } from '@/lib/date';
import type { ComponentProps, ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import { IconExternalLink, IconChevronRight, IconEyeOff } from '@tabler/icons-react';
import type { HeartbeatStatus } from '@flarewatch/shared';
import { Badge } from '@/components/ui/badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { RowBars, barsSummary } from '@/components/row-bars';
import { StatusIcon } from '@/components/status-icon';
import { AcknowledgedStatus } from '@/components/incident-acknowledgement';
import type { Incident, Maintenance, StatusView } from '@flarewatch/shared';
import { useMonitorStatus } from '@/lib/hooks/use-monitor-status';
import { uptimeTone } from '@/lib/color';
import type { AdminMonitor } from '@/lib/public-view';
import { deriveHeartbeat, type HeartbeatView } from '@/lib/heartbeat';
import { monitorState, type MonitorState } from '@/lib/monitor-state';
import { formatColoLabel } from '@/lib/cf-colos';
import { formatUptimeDisplay } from '@/lib/uptime';
import { cn } from '@/lib/utils';

const PHASE_STATUS_LABELS: Record<HeartbeatStatus, string> = {
  up: 'operational',
  late: 'running late',
  pending: 'waiting for first ping',
  running: 'running',
  down: 'overdue',
};

const CHECK_STATUS_LABELS: Partial<Record<MonitorState, string>> = {
  down: 'not operational',
  degraded: 'responding slowly',
};

export function PageTime({ sec, className }: { sec: number; className?: string }) {
  return (
    <time
      className={cn('whitespace-nowrap', className)}
      dateTime={new Date(sec * 1000).toISOString()}
    >
      {formatPageTime(sec)}
    </time>
  );
}

function HeartbeatMeta({ heartbeat }: { heartbeat: HeartbeatView }) {
  if (heartbeat.lastRunSec === undefined) return null;

  return (
    <>
      last run{' '}
      <PageTime sec={heartbeat.lastRunSec} className="font-medium tabular-nums text-foreground" />
    </>
  );
}

function acknowledgedIncident(
  state: StatusView,
  monitorId: string,
  shown: MonitorState,
): Incident | undefined {
  if (shown !== 'down') return undefined;
  return state.monitors[monitorId]?.incidents.find(
    (incident) => incident.end === undefined && incident.acked_at !== undefined,
  );
}

function rowLabel({
  name,
  heartbeat,
  shown,
  uptime,
  warning,
  acknowledged,
}: {
  name: string;
  heartbeat: HeartbeatView | null;
  shown: MonitorState;
  uptime: string;
  warning: string | undefined;
  acknowledged: boolean;
}): string {
  const ack = acknowledged ? ', acknowledged' : '';
  if (!heartbeat) {
    const status =
      shown === 'degraded' && warning ? warning : (CHECK_STATUS_LABELS[shown] ?? 'operational');
    return `${name}, ${status}${ack}, ${uptime}`;
  }

  const status = PHASE_STATUS_LABELS[shown === 'down' ? 'down' : heartbeat.phase];
  if (heartbeat.lastRunSec === undefined || heartbeat.deadlineSec === undefined) {
    return `${name}, ${status}${ack}, ${uptime}`;
  }

  return `${name}, ${status}${ack}, last run ${formatPageTime(heartbeat.lastRunSec)}, next expected by ${formatPageTime(heartbeat.deadlineSec)}`;
}

function MonitorSubLines({
  error,
  warning,
  heartbeat,
  latency,
  slowOverMs,
  operator,
  acknowledgement,
}: {
  error: string | null;
  warning: string | undefined;
  heartbeat: HeartbeatView | null;
  latency: { ping: number; loc: string } | null;
  slowOverMs: number | undefined;
  operator: boolean;
  acknowledgement: ReactNode;
}) {
  const reportedFailure = heartbeat?.phase === 'down' && heartbeat.lastResult === 'fail';
  const overdueDeadline =
    heartbeat?.phase === 'down' && heartbeat.lastResult !== 'fail'
      ? heartbeat.deadlineSec
      : undefined;

  return (
    <>
      {warning && (
        <p className="text-xs text-status-degraded-text line-clamp-2 wrap-break-word mt-0.5">
          {warning}
        </p>
      )}
      {error && !reportedFailure && !(overdueDeadline !== undefined && !operator) && (
        <p className="text-xs text-status-down-text line-clamp-2 wrap-break-word mt-0.5">{error}</p>
      )}
      {reportedFailure && (
        <p className="text-xs text-status-down-text line-clamp-2 wrap-break-word mt-0.5">
          Job reported failure
        </p>
      )}
      {overdueDeadline !== undefined && !operator && (
        <p className="text-xs text-status-down-text mt-0.5">
          {`Overdue, was expected by ${formatPageTime(overdueDeadline)}`}
        </p>
      )}
      {acknowledgement}
      <MonitorTimingLines heartbeat={heartbeat} latency={latency} slowOverMs={slowOverMs} />
    </>
  );
}

function MonitorTimingLines({
  heartbeat,
  latency,
  slowOverMs,
}: Pick<ComponentProps<typeof MonitorSubLines>, 'heartbeat' | 'latency' | 'slowOverMs'>) {
  const lateDeadline = heartbeat?.phase === 'late' ? heartbeat.deadlineSec : undefined;
  const runningStart = heartbeat?.phase === 'running' ? heartbeat.startedSec : undefined;
  return (
    <>
      {lateDeadline !== undefined && (
        <p className="text-xs text-status-degraded-text mt-0.5">
          Running late, expected by <PageTime sec={lateDeadline} />
        </p>
      )}
      {slowOverMs !== undefined && (
        <p className="text-xs text-status-degraded-text mt-0.5">
          {`Slow response, over ${slowOverMs}ms`}
        </p>
      )}
      {runningStart !== undefined && (
        <p className="text-xs text-muted-foreground mt-0.5">
          Running since <PageTime sec={runningStart} />
        </p>
      )}
      {heartbeat?.phase === 'pending' && (
        <p className="text-xs text-muted-foreground mt-0.5">Waiting for first ping</p>
      )}
      {heartbeat
        ? heartbeat.phase !== 'pending' && (
            <div className="@min-[641px]:hidden mt-1 text-xs text-muted-foreground">
              <HeartbeatMeta heartbeat={heartbeat} />
            </div>
          )
        : latency && (
            <div className="@min-[641px]:hidden mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
              <span className={cn('font-medium', latencyClass(slowOverMs))}>{latency.ping}ms</span>
              <span>{latency.loc}</span>
            </div>
          )}
    </>
  );
}

function MonitorHeading({ monitor, detail }: { monitor: AdminMonitor; detail: boolean }) {
  const Title = detail ? 'h1' : 'h3';
  return (
    <>
      <Title
        className={cn('min-w-0 font-medium text-foreground', detail && 'text-xl font-semibold')}
      >
        <span className={cn('wrap-break-word', !detail && 'line-clamp-2 sm:line-clamp-1')}>
          {monitor.name}
        </span>
      </Title>
      {detail && monitor.link && (
        <a
          href={monitor.link}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground hover:underline"
        >
          Open site
          <IconExternalLink className="size-3.5" aria-hidden="true" />
          <span className="sr-only">(opens in new tab)</span>
        </a>
      )}
      {monitor.private && (
        <Badge variant="outline" className="shrink-0">
          <IconEyeOff className="size-3" aria-hidden="true" />
          Private
          <span className="sr-only">{`${monitor.name} is private: visitors never see it`}</span>
        </Badge>
      )}
      {monitor.tooltip && (
        <Tooltip>
          <TooltipTrigger className="relative z-20 text-xs text-muted-foreground cursor-help">
            ⓘ
          </TooltipTrigger>
          <TooltipContent>{monitor.tooltip}</TooltipContent>
        </Tooltip>
      )}
    </>
  );
}

function latencyClass(slowOverMs: number | undefined): string {
  return slowOverMs === undefined ? 'text-foreground' : 'text-status-degraded-text';
}

function LatencyMeta({
  isProxy,
  latency,
  slowOverMs,
}: {
  isProxy?: boolean;
  latency: { ping: number; loc: string };
  slowOverMs: number | undefined;
}) {
  const coloLabel = formatColoLabel(latency.loc);

  return (
    <div className="hidden @min-[641px]:flex items-center gap-1.5 text-right whitespace-nowrap">
      <span className={cn('text-sm font-medium', latencyClass(slowOverMs))}>{latency.ping}ms</span>
      {isProxy ? (
        <span className="text-xs text-muted-foreground">{latency.loc}</span>
      ) : (
        <Tooltip>
          <TooltipTrigger className="relative z-20 text-xs text-muted-foreground cursor-help">
            {latency.loc}
          </TooltipTrigger>
          <TooltipContent>
            <div className="flex flex-col gap-1">
              <div className="font-medium">
                <span className="font-mono">{latency.loc}</span>
                {coloLabel && <span>{` — ${coloLabel}`}</span>}
              </div>
              <div className="opacity-80">
                Last check ran at this Cloudflare edge location (may differ from yours).
              </div>
            </div>
          </TooltipContent>
        </Tooltip>
      )}
    </div>
  );
}

export interface MonitorViewProps {
  monitor: AdminMonitor;
  state: StatusView;
  maintenances: Maintenance[];
  nowMs: number;
  operator?: boolean;
}

/**
 * Status icon, name, current state and uptime: the part the row and the detail
 * page share. In a row it also carries the link that covers the whole row.
 */
export function MonitorSummary({
  monitor,
  state,
  maintenances,
  nowMs,
  operator = false,
  detail,
  history,
}: MonitorViewProps & { detail: boolean; history?: string }) {
  const { uptimePercent, error, latency } = useMonitorStatus(monitor.id, state);
  const shown = monitorState(monitor, state, maintenances);
  const heartbeat = deriveHeartbeat(monitor, state);
  const warning = shown === 'degraded' ? state.monitors[monitor.id]?.warning : undefined;
  const slowOverMs =
    !heartbeat && shown === 'degraded' && !warning ? monitor.maxLatencyMs : undefined;
  const hasStarted = state.monitors[monitor.id]?.startedAt !== undefined;
  const uptimeDisplay = formatUptimeDisplay(uptimePercent, hasStarted, 2);
  const acknowledged = acknowledgedIncident(state, monitor.id, shown);

  const uptimeBadge = (
    <Badge variant={uptimeTone(heartbeat !== null, shown, uptimePercent)}>{uptimeDisplay}</Badge>
  );

  return (
    <div
      className="flex items-start gap-2.5 [view-transition-name:var(--vt)]"
      style={{ '--vt': `monitor-${monitor.id.replace(/[^\w-]/g, '_')}` }}
    >
      {!detail && (
        <Link
          to="/monitors/$monitorId"
          params={{ monitorId: monitor.id }}
          className="absolute inset-0 z-10 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset"
          aria-label={`${rowLabel({ name: monitor.name, heartbeat, shown, uptime: uptimeDisplay, warning, acknowledged: acknowledged !== undefined })}, ${history}`}
        />
      )}
      <div className="shrink-0 mt-0.5">
        <StatusIcon state={shown} />
      </div>

      <div className="flex-1 min-w-0">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
          <MonitorHeading monitor={monitor} detail={detail} />
        </div>

        <MonitorSubLines
          error={shown === 'down' && error ? error : null}
          warning={warning}
          heartbeat={heartbeat}
          latency={latency}
          slowOverMs={slowOverMs}
          operator={operator}
          acknowledgement={
            acknowledged && (
              <AcknowledgedStatus
                incident={acknowledged}
                nowMs={nowMs}
                operator={operator}
                compact
              />
            )
          }
        />
      </div>

      <div className="flex h-5 shrink-0 items-center gap-2.5">
        {heartbeat
          ? heartbeat.phase !== 'pending' && (
              <div className="hidden @min-[641px]:block text-right text-xs whitespace-nowrap text-muted-foreground">
                <HeartbeatMeta heartbeat={heartbeat} />
              </div>
            )
          : latency && (
              <LatencyMeta isProxy={monitor.isProxy} latency={latency} slowOverMs={slowOverMs} />
            )}

        {heartbeat ? (
          <Tooltip>
            <TooltipTrigger className="relative z-20 cursor-help">{uptimeBadge}</TooltipTrigger>
            <TooltipContent>
              Uptime samples this monitor once a minute with the cron run, not once per job run.
            </TooltipContent>
          </Tooltip>
        ) : (
          uptimeBadge
        )}

        {!detail && <IconChevronRight className="size-4 shrink-0 text-muted-foreground" />}
      </div>
    </div>
  );
}

/** One line in the monitor list; the whole row opens the monitor's page. */
export function MonitorRow({ monitor, state, maintenances, nowMs, operator }: MonitorViewProps) {
  const heartbeat = deriveHeartbeat(monitor, state);
  const checks = state.monitors[monitor.id]?.checks ?? [];
  return (
    <div
      data-slot="monitor-row"
      className="@container relative px-3 py-2 transition-colors hover:bg-muted/50"
    >
      <MonitorSummary
        monitor={monitor}
        state={state}
        maintenances={maintenances}
        nowMs={nowMs}
        operator={operator}
        detail={false}
        history={barsSummary(checks, heartbeat)}
      />
      <RowBars monitorId={monitor.id} checks={checks} heartbeat={heartbeat} />
    </div>
  );
}
