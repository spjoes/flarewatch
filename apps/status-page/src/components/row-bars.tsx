import { useState, type ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import type { CheckSample, HeartbeatRun } from '@flarewatch/shared';
import { CHECK_HISTORY, HEARTBEAT_RUN_HISTORY } from '@flarewatch/shared';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { RUN_CELL_CLASSES, RUNNING_CELL_CLASSES } from '@/components/ui/status-cell';
import type { HeartbeatView } from '@/lib/heartbeat';
import { formatPageTimestamp } from '@/lib/date';
import { cn } from '@/lib/utils';

/** Cells shown in a narrow row: the newest 30. */
const NARROW_CELLS = 30;

const CELL = 'min-w-0 flex-1 rounded-xs';
const BLANK = 'bg-status-unknown-bg';

/**
 * Narrow rows hide the older cells with a container query, which keeps server and browser
 * output identical.
 */
function narrow(index: number, total: number): string | undefined {
  return index < total - NARROW_CELLS ? '@max-[641px]:hidden' : undefined;
}

function Strip({ decorative, children }: { decorative: boolean; children: ReactNode }) {
  return (
    <div
      aria-hidden={decorative || undefined}
      data-slot="row-bars"
      className="mt-1.5 mr-6.5 mb-0.5 ml-7.5 flex h-4 items-stretch gap-0.5"
    >
      {children}
    </div>
  );
}

/** Status, time, latency and, for a failure, why: everything the hub recorded of one check. */
export function checkDetail(check: CheckSample): string[] {
  const latency = check.ok || check.ping > 0 ? `${check.ping} ms` : 'No response';
  return [
    `${check.ok ? 'Up' : 'Down'} · ${formatPageTimestamp(check.time)}`,
    latency,
    ...(check.error ? [check.error] : []),
  ];
}

/**
 * One cell per check the hub recorded, oldest on the left. Grey blanks fill the strip to
 * CHECK_HISTORY when the history is shorter; nothing stands in for a check that did not run.
 *
 * The cells are plain spans and the strip is the one tooltip trigger, showing the cell under
 * the pointer: a tooltip per cell would make every dashboard row slow to hydrate. The strip sits
 * above the row link and is itself a link to the same page, so a click opens the monitor page
 * even before the page hydrates. Pointer only: out of the tab order and hidden from assistive
 * tech, since the row link's label sums the strip up.
 */
function CheckBars({ monitorId, checks }: { monitorId: string; checks: CheckSample[] }) {
  const [active, setActive] = useState<number | null>(null);
  const recent = checks.slice(-CHECK_HISTORY);
  const blanks = CHECK_HISTORY - recent.length;
  const shown = active === null ? undefined : recent[active];
  const [title, ...rest] = shown ? checkDetail(shown) : [];

  function pointAt(target: EventTarget) {
    if (!(target instanceof HTMLElement)) return;
    const index = target.dataset.check;
    // A gap between cells keeps the cell last shown; a blank closes the detail.
    if (index !== undefined) setActive(Number(index));
    else if (target.dataset.blank !== undefined) setActive(null);
  }

  return (
    <Tooltip
      open={shown !== undefined}
      onOpenChange={(open) => {
        if (!open) setActive(null);
      }}
      trackCursorAxis="x"
    >
      <TooltipTrigger
        render={<Link to="/monitors/$monitorId" params={{ monitorId }} />}
        data-slot="row-bars"
        tabIndex={-1}
        aria-hidden="true"
        className="relative z-20 mt-1.5 mr-6.5 mb-0.5 ml-7.5 flex h-4 cursor-pointer items-stretch gap-0.5"
        onPointerOver={(event) => pointAt(event.target)}
        onPointerLeave={() => setActive(null)}
      >
        {Array.from({ length: blanks }, (_, index) => (
          <span
            key={`blank-${index}`}
            data-blank=""
            className={cn(CELL, BLANK, narrow(index, CHECK_HISTORY))}
          />
        ))}
        {recent.map((check, index) => (
          <span
            key={check.time}
            data-check={index}
            className={cn(
              CELL,
              check.ok ? 'bg-status-operational' : 'bg-status-down',
              narrow(blanks + index, CHECK_HISTORY),
            )}
          />
        ))}
      </TooltipTrigger>
      {/* Never under the pointer's click: it only shows the detail. */}
      <TooltipContent side="top" className="pointer-events-none max-w-72">
        <div className="font-medium">{title}</div>
        {rest.map((line) => (
          <div key={line} className="break-words text-muted-foreground">
            {line}
          </div>
        ))}
      </TooltipContent>
    </Tooltip>
  );
}

/** A job's runs. Display only: the row is the link, and the monitor page has the run detail. */
function RunBars({ heartbeat }: { heartbeat: HeartbeatView }) {
  const filled = (heartbeat.runs ?? []).map((run) => ({
    key: `${run.at}-${run.outcome}`,
    className: RUN_CELL_CLASSES[run.outcome],
  }));
  if (heartbeat.phase === 'running') {
    filled.push({ key: 'running', className: RUNNING_CELL_CLASSES });
  }
  const cells = [
    ...Array.from({ length: Math.max(0, HEARTBEAT_RUN_HISTORY - filled.length) }, (_, index) => ({
      key: `blank-${index}`,
      className: BLANK,
    })),
    ...filled,
  ];
  return (
    <Strip decorative>
      {cells.map((cell, index) => (
        <span key={cell.key} className={cn(CELL, narrow(index, cells.length), cell.className)} />
      ))}
    </Strip>
  );
}

export function RowBars({
  monitorId,
  checks,
  heartbeat,
}: {
  monitorId: string;
  checks: CheckSample[];
  heartbeat: HeartbeatView | null;
}) {
  if (!heartbeat) return <CheckBars monitorId={monitorId} checks={checks} />;
  // 90 grey cells say nothing about a job that has not run yet.
  if (heartbeat.phase === 'pending') return null;
  return <RunBars heartbeat={heartbeat} />;
}

/** Screen-reader text for the row link, which sums up the strip. */
export function barsSummary(checks: CheckSample[], heartbeat: HeartbeatView | null): string {
  if (heartbeat) {
    const runs = heartbeat.runs ?? [];
    if (runs.length === 0) return 'no runs yet';
    const count = (outcome: HeartbeatRun['outcome']) =>
      runs.filter((run) => run.outcome === outcome).length;
    return `last ${runs.length} runs: ${count('miss')} missed, ${count('fail')} failed, ${count('late')} late`;
  }
  const recent = checks.slice(-CHECK_HISTORY);
  if (recent.length === 0) return 'no checks recorded yet';
  const failed = recent.filter((check) => !check.ok).length;
  const span = `the last ${recent.length} ${recent.length === 1 ? 'check' : 'checks'}`;
  return failed === 0 ? `all of ${span} passed` : `${failed} of ${span} failed`;
}
