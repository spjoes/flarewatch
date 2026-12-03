import { FailureStreakState, stepFailureStreak } from './failure-streak';
import { DurableObject } from 'cloudflare:workers';
import { initialRunStatus } from '@flarewatch/shared/initial-run';
import * as z from 'zod/mini';
import {
  isMaintenanceActive,
  coversMonitor,
  DEFAULT_SSL_EXPIRY_THRESHOLD_DAYS,
  maintenanceExpiresAt,
  parseAnnouncements,
  isJsonObject,
  MAX_ANNOUNCEMENT_UPDATES,
  normalizeAnnouncement,
  toStoredAnnouncement,
  parseHeartbeatSignal,
  parseMaintenances,
  type Announcement,
  type Maintenance,
  parseHeartbeatState,
  type CheckResult,
  type CheckResultWithLocation,
  type HeartbeatMonitor,
  type HeartbeatState,
  type LatencySample,
  type CheckSample,
  CHECK_HISTORY,
  type MonitorTarget,
  type Monitor,
  type MonitorView,
  type HubView,
  type PageConfig,
} from '@flarewatch/shared';
import type { Env } from '../env';
import {
  Subscribers,
  defaultMaxSubscribers,
  drainSubscribers,
  subscriberAlarmSchema,
  type SubscriberSettings,
} from './subscribers';
import {
  Alerts,
  recoveryAlert,
  routesToWebhook,
  type Alert,
  type AlertOutcome,
  type AlertPolicy,
} from './alerts';
import { applyPing, evaluateHeartbeat, withMisses, type PingKind } from './heartbeat';
import { Incidents, type IncidentUpdate } from './incidents';
import { migrate, parseChecks, parseHour, parseLatest, type CheckEntry } from './schema';
import { durableObjectSql, parseJson, ROW_BYTES, setMeta, type Sql, utf8Bytes } from './sql';

/** How long History keeps closed incidents and ended maintenance windows. */
const HISTORY_RETENTION_SECONDS = 90 * 24 * 60 * 60;
const LATENCY_RETENTION_SECONDS = 12 * 60 * 60;
const HOUR = 60 * 60;
const MAX_MAINTENANCES = 100;
const MAX_ANNOUNCEMENTS = 50;
const MAX_EXPIRY_CLAIMS = 32;

/** A check monitor's result, or a heartbeat monitor, which the hub evaluates from its pings. */
export type CheckRecord =
  | { monitor: MonitorTarget; check?: CheckResultWithLocation }
  | { monitor: HeartbeatMonitor };

type MonitorRow = {
  id: string;
  started_at: number | null;
  heartbeat: string | null;
  failure_count: number;
  first_failure_at: number | null;
  warning: string | null;
};

/** One check run's samples: monitor id to [latency, location]. */
type Samples = Record<string, [number, string]>;

/** Characters a failure reason keeps in the check history. */
export const CHECK_ERROR_CHARS = 120;

/** A failure reason as the check history keeps it: one line, no control characters, short. */
export function checkErrorText(error: string): string {
  const visible = Array.from(error, (char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f ? ' ' : char;
  }).join('');
  const chars = Array.from(visible.replace(/\s+/g, ' ').trim());
  return chars.length > CHECK_ERROR_CHARS
    ? `${chars.slice(0, CHECK_ERROR_CHARS - 1).join('')}…`
    : chars.join('');
}

function checkEntry(time: number, result: CheckResult): CheckEntry {
  const ping = result.latency ?? 0;
  return result.ok ? [time, 1, ping] : [time, 0, ping, checkErrorText(result.error)];
}

/**
 * Bytes meta.checks may take: well inside the row, which also holds every monitor's latest
 * sample. A full history without reasons is about 1.3 KB a monitor.
 */
export const CHECK_HISTORY_BYTES = 1_000_000;

/**
 * The check histories as JSON within CHECK_HISTORY_BYTES. Past it, reasons go first, oldest
 * first, since a failed check without its reason still shows as failed; then the oldest checks.
 */
export function fitChecks(checks: Record<string, CheckEntry[]>): string {
  const json = JSON.stringify(checks);
  // Bytes over budget, counted down as parts go, so the JSON is built once more, not per step.
  let over = utf8Bytes(json) - CHECK_HISTORY_BYTES;
  if (over <= 0) return json;
  const lists = Object.values(checks);
  for (let position = 0; position < CHECK_HISTORY && over > 0; position++) {
    for (const list of lists) {
      const entry = list[position];
      if (entry?.length !== 4) continue;
      over -= utf8Bytes(JSON.stringify(entry[3])) + 1;
      list[position] = [entry[0], entry[1], entry[2]];
    }
  }
  let drop = 0;
  for (; drop < CHECK_HISTORY && over > 0; drop++) {
    for (const list of lists) {
      const entry = list[drop];
      if (entry) over -= utf8Bytes(JSON.stringify(entry)) + 1;
    }
  }
  const fit = (dropped: number) =>
    JSON.stringify(
      Object.fromEntries(Object.entries(checks).map(([id, list]) => [id, list.slice(dropped)])),
    );
  let result = fit(drop);
  // The count above is exact but for a comma a list may not have; one more check settles it.
  while (utf8Bytes(result) > CHECK_HISTORY_BYTES && drop < CHECK_HISTORY) result = fit(++drop);
  return result;
}

function checkSample([time, ok, ping, error]: CheckEntry): CheckSample {
  return { time, ok: ok === 1, ping, ...(error !== undefined && { error }) };
}

function readHeartbeat(row: MonitorRow | undefined): HeartbeatState | null {
  return row?.heartbeat ? parseHeartbeatState(parseJson(row.heartbeat)) : null;
}

/**
 * The only owner of monitor state: incidents, latency samples and heartbeat
 * state. Check runs record into it and the status page reads from it.
 */
export class MonitorHub extends DurableObject<Env> {
  private readonly sql: Sql;
  private readonly incidents: Incidents;
  private readonly alerts: Alerts;
  private readonly subscribers: Subscribers;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = durableObjectSql(ctx.storage);
    migrate(this.sql);
    this.incidents = new Incidents(this.sql);
    this.alerts = new Alerts(this.sql);
    this.subscribers = new Subscribers(this.sql);
  }

  claimInitialCheck(nowMs: number): boolean {
    return this.sql.transaction(() => {
      const rows = this.sql.exec<{ key: string; value: string }>(
        "SELECT key, value FROM meta WHERE key IN ('last_update', 'initial_trigger')",
      );
      const meta = Object.fromEntries(rows.map(({ key, value }) => [key, value]));
      if (initialRunStatus(meta.last_update, meta.initial_trigger, nowMs).status !== 'no-run')
        return false;
      setMeta(this.sql, 'initial_trigger', String(nowMs));
      return true;
    });
  }

  /**
   * Stores one check run. With an alert policy it also
   * decides the run's alerts; confirmAlerts records how each one's delivery went.
   */
  record(
    now: number,
    records: CheckRecord[],
    policy?: AlertPolicy,
    subscribers = false,
    page?: Pick<PageConfig, 'subscribers' | 'visibility'>,
  ): { updates: IncidentUpdate[]; alerts: Alert[] } {
    return this.sql.transaction(() => {
      const [last] = this.sql.exec<{
        value: string;
        runs: number;
        latest: string;
        checks: string;
      }>("SELECT value, runs, latest, checks FROM meta WHERE key = 'last_update'");
      // A run that outlasted a later one would put older results over newer ones.
      if (last && now < Number(last.value)) return { updates: [], alerts: [] };
      if (page) {
        const value = JSON.stringify(
          subscriberAlarmSchema.parse({
            subscribers: page.subscribers,
            visibility: page.visibility,
            monitors: records.map(({ monitor }) => monitor),
          }),
        );
        if (new TextEncoder().encode(value).length > ROW_BYTES)
          throw new Error('Subscriber alarm settings exceed the hub row limit');
        const [stored] = this.sql.exec<{ value: string }>(
          "SELECT value FROM meta WHERE key = 'subscriber_settings'",
        );
        if (stored?.value !== value) {
          setMeta(this.sql, 'subscriber_settings', value);
          if (page.subscribers && page.visibility !== 'private')
            this.ctx.waitUntil(this.scheduleSubscriberAlarm(now));
        }
      }
      const run = (last?.runs ?? 0) + 1;
      const rows = new Map(
        this.sql
          .exec<MonitorRow>(
            'SELECT id, started_at, heartbeat, failure_count, first_failure_at, warning FROM monitors',
          )
          .map((row) => [row.id, row]),
      );
      const open = this.incidents.open();
      const updates: IncidentUpdate[] = [];
      const samples: Samples = {};
      const checked = new Map<string, CheckEntry>();
      const latest = new Map(Object.entries(parseLatest(last?.latest ?? null)));
      const warningAlerts: Alert[] = [];
      const warnings = new Map([...rows].map(([id, row]) => [id, parseWarning(row.warning)]));
      const maintenances = this.maintenances();
      const activeMaintenances = maintenances.filter((maintenance) =>
        isMaintenanceActive(maintenance, now * 1000),
      );

      for (const record of records) {
        const { monitor } = record;
        const row = rows.get(monitor.id);
        let result: CheckResult | undefined;

        if (record.monitor.method !== 'HEARTBEAT') {
          const check = 'check' in record ? record.check : undefined;
          if (!check) continue;
          result = check.result;
          // A proxy names its own location; a long one would bloat the hour's row.
          samples[monitor.id] = [result.latency ?? 0, check.location.slice(0, 64)];
          latest.set(monitor.id, {
            ping: result.latency ?? 0,
            loc: check.location.slice(0, 64),
            time: now,
          });
          // Left from when this id was a heartbeat monitor; the view would show the job's status.
          if (row?.heartbeat) {
            this.sql.exec('UPDATE monitors SET heartbeat = NULL WHERE id = ?', monitor.id);
          }
        } else {
          const stored = readHeartbeat(row);
          const evaluation = evaluateHeartbeat(
            record.monitor,
            parseHeartbeatSignal(stored ?? {}) ?? {},
            now,
          );
          result = evaluation.result;
          const heartbeat = JSON.stringify(
            withMisses(record.monitor, evaluation.heartbeat, stored?.misses, now),
          );
          if (heartbeat !== row?.heartbeat) this.writeHeartbeat(monitor.id, heartbeat);
        }

        if (!result) continue;
        if (!row?.started_at) {
          this.sql.exec(
            `INSERT INTO monitors (id, started_at) VALUES (?, ?)
             ON CONFLICT (id) DO UPDATE SET started_at = excluded.started_at`,
            monitor.id,
            now,
          );
        }
        let warning = result.ok ? result.warning : undefined;
        if (result.ok && monitor.method !== 'HEARTBEAT' && monitor.sslCheckEnabled && result.ssl) {
          const ssl = result.ssl;
          if (ssl.expiryDate <= now)
            result = { ok: false, error: 'Certificate has expired', latency: result.latency };
          else if (
            ssl.daysUntilExpiry <=
            (monitor.sslCheckDaysBeforeExpiry ?? DEFAULT_SSL_EXPIRY_THRESHOLD_DAYS)
          ) {
            warning = {
              text: `Certificate expires on ${new Date(ssl.expiryDate * 1000).toISOString().slice(0, 10)} (${ssl.daysUntilExpiry} days remaining)`,
              expiryDate: ssl.expiryDate,
            };
          }
        }
        if (monitor.method !== 'HEARTBEAT') checked.set(monitor.id, checkEntry(now, result));
        const warningJson = warning ? JSON.stringify(warning) : null;
        if (warningJson !== (row?.warning ?? null))
          this.sql.exec('UPDATE monitors SET warning = ? WHERE id = ?', warningJson, monitor.id);
        warnings.set(monitor.id, warning);
        const streak = stepFailureStreak(
          row && row.failure_count > 0
            ? {
                state: FailureStreakState.Counting,
                count: row.failure_count,
                first: row.first_failure_at ?? now,
              }
            : { state: FailureStreakState.Clear },
          {
            type: result.ok ? 'passed' : 'failed',
            now,
            heartbeat: monitor.method === 'HEARTBEAT',
            hasOpenIncident: open.has(monitor.id),
            threshold: monitor.method === 'HEARTBEAT' ? 1 : (monitor.downAfterChecks ?? 1),
          },
        );
        if (streak.write) {
          this.sql.exec(
            'UPDATE monitors SET failure_count = ?, first_failure_at = ? WHERE id = ?',
            streak.next.state === FailureStreakState.Counting ? streak.next.count : 0,
            streak.next.state === FailureStreakState.Counting ? streak.next.first : null,
            monitor.id,
          );
        }
        if (!streak.apply) continue;
        updates.push(
          this.incidents.apply(monitor.id, result, open.get(monitor.id), now, streak.first),
        );
      }

      if (Object.keys(samples).length > 0) {
        const json = JSON.stringify(samples);
        this.sql.exec(
          `INSERT INTO latency (hour, data) VALUES (?, json_object(?, json(?)))
           ON CONFLICT (hour) DO UPDATE SET data = json_set(data, ?, json(?))`,
          Math.floor(now / HOUR),
          String(now),
          json,
          `$."${now}"`,
          json,
        );
      }
      if (policy) {
        for (const { monitor } of records) {
          const warning = warnings.get(monitor.id);
          if (
            !warning ||
            !routesToWebhook(policy, monitor.id) ||
            policy.skipIds.includes(monitor.id) ||
            activeMaintenances.some((maintenance) => coversMonitor(maintenance, monitor.id))
          )
            continue;
          this.sql.exec(
            'DELETE FROM expiry_alerts WHERE monitor_id = ? AND expiry_date < ?',
            monitor.id,
            now - HISTORY_RETENTION_SECONDS,
          );
          const claimed = this.sql.exec(
            `INSERT INTO expiry_alerts (monitor_id, expiry_date, run) VALUES (?, ?, ?)
               ON CONFLICT DO UPDATE SET run = excluded.run, retry_run = NULL
               WHERE retry_run IS NOT NULL AND retry_run <= excluded.run RETURNING monitor_id`,
            monitor.id,
            warning.expiryDate,
            run,
          );
          if (claimed.length > 0) {
            this.sql.exec(
              `DELETE FROM expiry_alerts WHERE monitor_id = ? AND expiry_date IN (
                 SELECT expiry_date FROM expiry_alerts WHERE monitor_id = ?
                 ORDER BY run DESC, expiry_date DESC LIMIT -1 OFFSET ?
               )`,
              monitor.id,
              monitor.id,
              MAX_EXPIRY_CLAIMS,
            );
            warningAlerts.push({
              monitorId: monitor.id,
              incident: 0,
              kind: 'expiry',
              incidentStartTime: now,
              error: warning.text,
              alsoDown: [],
              reopenedAt: null,
              run,
              expiryDate: warning.expiryDate,
            });
          }
        }
      }
      this.sql.exec(
        'DELETE FROM latency WHERE hour < ?',
        Math.floor((now - LATENCY_RETENTION_SECONDS) / HOUR),
      );

      // A run lists every configured monitor. One that left the config ends its
      // outage now, and its row goes once retention below has removed its incidents.
      const configured = new Set(records.map(({ monitor }) => monitor.id));
      for (const [monitorId, incident] of open) {
        if (!configured.has(monitorId)) this.incidents.close(incident, now);
      }
      this.incidents.expire(now - HISTORY_RETENTION_SECONDS);
      for (const id of rows.keys()) {
        if (!configured.has(id) && !this.incidents.has(id)) {
          this.sql.exec('DELETE FROM monitors WHERE id = ?', id);
        }
      }
      for (const maintenance of maintenances) {
        const expiresAt = maintenanceExpiresAt(maintenance);
        if (expiresAt !== undefined && expiresAt < (now - HISTORY_RETENTION_SECONDS) * 1000) {
          this.sql.exec('DELETE FROM maintenances WHERE id = ?', maintenance.id);
        }
      }
      // Each configured check monitor's latest checks, this run's appended. A monitor that was
      // not due keeps its list as it was, and one that left the config drops out.
      const history = parseChecks(last?.checks ?? null);
      const checks = Object.fromEntries(
        records.flatMap(({ monitor }) => {
          if (monitor.method === 'HEARTBEAT') return [];
          const own = Object.prototype.hasOwnProperty.call(history, monitor.id)
            ? (history[monitor.id] ?? [])
            : [];
          const entry = checked.get(monitor.id);
          const list = (entry ? [...own, entry] : own).slice(-CHECK_HISTORY);
          return list.length > 0 ? [[monitor.id, list]] : [];
        }),
      );
      this.sql.exec(
        `INSERT INTO meta (key, value, runs, latest, checks) VALUES ('last_update', ?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, runs = excluded.runs,
           latest = excluded.latest, checks = excluded.checks`,
        String(now),
        run,
        JSON.stringify(
          Object.fromEntries(
            records.flatMap(({ monitor }) => {
              const sample = latest.get(monitor.id);
              return monitor.method !== 'HEARTBEAT' && sample ? [[monitor.id, sample]] : [];
            }),
          ),
        ),
        fitChecks(checks),
      );
      const alerts = policy
        ? this.alerts.decide(
            {
              now,
              runNumber: run,
              monitors: records.map(({ monitor }) => monitor),
              updates,
              openBefore: open,
              openNow: this.incidents.open(),
              activeMaintenances,
            },
            policy,
          )
        : [];
      if (subscribers) {
        const monitors = records.map(({ monitor }) => monitor);
        const enqueue = (event: Alert) => {
          if (this.subscribers.enqueue(event, monitors, now)) {
            this.ctx.waitUntil(this.scheduleSubscriberAlarm(now));
          }
        };
        for (const event of alerts) enqueue(event);
        for (const update of updates) {
          if (update.changeType !== 'up' || policy?.skipIds.includes(update.monitorId)) continue;
          const closed = open.get(update.monitorId);
          if (closed?.alert.subscriberNotified && closed.alert.state !== 'sent') {
            enqueue(
              recoveryAlert(
                update.monitorId,
                closed.id,
                closed.reopenedAt,
                run,
                update.incidentStartTime,
                closed.upSince ?? now,
              ),
            );
          }
        }
      }
      if (!policy) this.sql.exec('DELETE FROM pending_recoveries');
      return { updates, alerts: [...alerts, ...warningAlerts] };
    });
  }

  subscribe(email: string, now: number, maxSubscribers = defaultMaxSubscribers()): boolean {
    const added = this.subscribers.subscribe(email, now, maxSubscribers);
    if (added) this.ctx.waitUntil(this.scheduleSubscriberAlarm(now));
    return added;
  }

  confirmSubscriber(email: string, generation: string, now: number): boolean {
    return this.subscribers.confirm(email, generation, now);
  }

  unsubscribe(email: string): void {
    this.subscribers.unsubscribe(email);
  }

  subscriberCount(): number {
    return this.subscribers.count();
  }

  private async scheduleSubscriberAlarm(now: number): Promise<void> {
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > now * 1000) await this.ctx.storage.setAlarm(now * 1000);
  }

  async drainSubscriberOutbox(
    settings: SubscriberSettings,
    monitors: Monitor[],
    now: number,
  ): Promise<void> {
    await drainSubscribers(
      this.subscribers,
      this.sql,
      this.ctx.storage,
      settings,
      monitors,
      this.env,
      () => now,
    );
  }

  override async alarm(): Promise<void> {
    const [stored] = this.sql.exec<{ value: string }>(
      "SELECT value FROM meta WHERE key = 'subscriber_settings'",
    );
    if (!stored) return;
    const settings = subscriberAlarmSchema.parse(parseJson(stored.value));
    if (!settings.subscribers || settings.visibility === 'private') return;
    await drainSubscribers(
      this.subscribers,
      this.sql,
      this.ctx.storage,
      settings.subscribers,
      settings.monitors,
      this.env,
      () => Math.floor(Date.now() / 1000),
    );
  }

  confirmAlerts(outcomes: AlertOutcome[]): void {
    this.sql.transaction(() => this.alerts.record(outcomes));
  }

  /** Records a job's ping. Its status changes at the next check run. */
  ping(monitor: HeartbeatMonitor, kind: PingKind, now: number, message?: string): void {
    this.sql.transaction(() => {
      const [row] = this.sql.exec<MonitorRow>(
        'SELECT id, started_at, heartbeat FROM monitors WHERE id = ?',
        monitor.id,
      );
      const stored = readHeartbeat(row);
      const signal = applyPing(
        monitor,
        parseHeartbeatSignal(stored ?? {}) ?? {},
        kind,
        now,
        message,
      );
      const heartbeat: HeartbeatState = {
        ...signal,
        status: stored?.status ?? 'pending',
        ...(stored?.deadline !== undefined && { deadline: stored.deadline }),
        ...(stored?.misses && { misses: stored.misses }),
      };
      this.writeHeartbeat(monitor.id, JSON.stringify(heartbeat));
    });
  }

  private writeHeartbeat(monitorId: string, heartbeat: string): void {
    this.sql.exec(
      `INSERT INTO monitors (id, heartbeat) VALUES (?, ?)
       ON CONFLICT (id) DO UPDATE SET heartbeat = excluded.heartbeat`,
      monitorId,
      heartbeat,
    );
  }

  ackIncident(monitorId: string, by: string): boolean {
    return this.incidents.ack(monitorId, by, Math.floor(Date.now() / 1000));
  }

  view(): HubView {
    const [meta] = this.sql.exec<{ value: string; latest: string; checks: string }>(
      "SELECT value, latest, checks FROM meta WHERE key = 'last_update'",
    );
    const incidents = this.incidents.byMonitor();
    const latest = parseLatest(meta?.latest ?? null);
    const history = parseChecks(meta?.checks ?? null);

    const monitors: Record<string, MonitorView> = {};
    for (const row of this.sql.exec<MonitorRow>(
      'SELECT id, started_at, heartbeat, warning FROM monitors',
    )) {
      const list = incidents.get(row.id) ?? [];
      const heartbeat = readHeartbeat(row);
      const sample = Object.prototype.hasOwnProperty.call(latest, row.id)
        ? latest[row.id]
        : undefined;
      const down = list[list.length - 1]?.end === undefined && list.length > 0;
      const warning = parseWarning(row.warning);
      const recent =
        !heartbeat && Object.prototype.hasOwnProperty.call(history, row.id)
          ? history[row.id]
          : undefined;
      monitors[row.id] = {
        status: down ? 'down' : (heartbeat?.status ?? (warning ? 'degraded' : 'up')),
        ...(warning && { warning: warning.text }),
        incidents: list,
        ...(row.started_at !== null && { startedAt: row.started_at }),
        ...(sample && { latest: sample }),
        ...(heartbeat && { heartbeat }),
        ...(recent && recent.length > 0 && { checks: recent.map(checkSample) }),
      };
    }

    return {
      lastUpdate: meta ? Number(meta.value) : 0,
      monitors,
      maintenances: this.maintenances(),
      announcements: this.announcements(),
    };
  }

  /** Oldest start first. */
  maintenances(): Maintenance[] {
    return parseMaintenances(
      this.sql
        .exec<{ data: string }>('SELECT data FROM maintenances')
        .map(({ data }) => parseJson(data)),
    ).sort((a, b) => new Date(a.start).getTime() - new Date(b.start).getTime());
  }

  /** False, and nothing stored, when the id is new and the hub already holds MAX_MAINTENANCES. */
  putMaintenance(maintenance: Maintenance): boolean {
    const [existing] = this.sql.exec('SELECT 1 FROM maintenances WHERE id = ?', maintenance.id);
    if (!existing) {
      const [row] = this.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM maintenances');
      if ((row?.count ?? 0) >= MAX_MAINTENANCES) return false;
    }
    this.sql.exec(
      `INSERT INTO maintenances (id, data) VALUES (?, ?)
       ON CONFLICT (id) DO UPDATE SET data = excluded.data`,
      maintenance.id,
      JSON.stringify(maintenance),
    );
    return true;
  }

  deleteMaintenance(id: string): boolean {
    const [row] = this.sql.exec<{ id: string }>(
      'DELETE FROM maintenances WHERE id = ? RETURNING id',
      id,
    );
    return row !== undefined;
  }

  announcements(): Announcement[] {
    return parseAnnouncements(
      this.sql
        .exec<{ data: string }>('SELECT data FROM announcements')
        .map(({ data }) => parseJson(data)),
    ).sort((a, b) => b.createdAt - a.createdAt);
  }

  putAnnouncement(announcement: Announcement): boolean {
    const [existing] = this.sql.exec<{ data: string }>(
      'SELECT data FROM announcements WHERE id = ?',
      announcement.id,
    );
    if (!existing) {
      const [row] = this.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM announcements');
      if ((row?.count ?? 0) >= MAX_ANNOUNCEMENTS) return false;
    }
    const current = existing && toStoredAnnouncement(parseJson(existing.data), { capped: false });
    if (current?.kind === 'incident') {
      announcement = {
        ...announcement,
        kind: 'incident',
        updates: current.updates ?? [],
        status:
          current.updates?.[current.updates.length - 1]?.status ??
          announcement.status ??
          'investigating',
      };
    }
    this.sql.exec(
      `INSERT INTO announcements (id, data) VALUES (?, ?)
       ON CONFLICT (id) DO UPDATE SET data = excluded.data`,
      announcement.id,
      JSON.stringify(announcement),
    );
    return true;
  }

  appendAnnouncementUpdate(
    id: string,
    input: unknown,
  ): { announcement: Announcement } | { status: 400 | 404 | 409; error: string } {
    const [row] = this.sql.exec<{ data: string }>(
      'SELECT data FROM announcements WHERE id = ?',
      id,
    );
    const current = row && toStoredAnnouncement(parseJson(row.data), { capped: false });
    if (!current) return { status: 404, error: 'Announcement not found' };
    if ((current.updates?.length ?? 0) >= MAX_ANNOUNCEMENT_UPDATES)
      return {
        status: 409,
        error: `Updates must contain at most ${MAX_ANNOUNCEMENT_UPDATES} entries`,
      };
    if (!isJsonObject(input)) return { status: 400, error: 'Invalid update' };
    const now = Date.now();
    const result = normalizeAnnouncement({
      ...current,
      updates: [
        ...(current.updates ?? []),
        {
          status: input.status,
          body: input.body,
          by: input.by,
          at: new Date(now).toISOString(),
        },
      ],
    });
    if ('error' in result) return { status: 400, error: result.error };
    const announcement = { ...current, ...result.value, updatedAt: now };
    const data = JSON.stringify(announcement);
    if (utf8Bytes(id) + utf8Bytes(data) > ROW_BYTES)
      return { status: 400, error: 'Announcement exceeds the row size limit' };
    this.sql.exec('UPDATE announcements SET data = ? WHERE id = ?', data, id);
    return { announcement };
  }

  deleteAnnouncement(id: string): boolean {
    const [row] = this.sql.exec<{ id: string }>(
      'DELETE FROM announcements WHERE id = ? RETURNING id',
      id,
    );
    return row !== undefined;
  }

  /** The last 12 hours before `now`, oldest first. */
  latency(monitorId: string, now: number): LatencySample[] {
    const cutoff = now - LATENCY_RETENTION_SECONDS;
    const samples: LatencySample[] = [];
    for (const { data } of this.sql.exec<{ data: string }>(
      'SELECT data FROM latency WHERE hour >= ?',
      Math.floor(cutoff / HOUR),
    )) {
      for (const [at, run] of Object.entries(parseHour(data))) {
        const sample = Object.prototype.hasOwnProperty.call(run, monitorId)
          ? run[monitorId]
          : undefined;
        const time = Number(at);
        if (sample && time >= cutoff) samples.push({ ping: sample[0], loc: sample[1], time });
      }
    }
    return samples.sort((a, b) => a.time - b.time);
  }
}

const warningSchema = z.object({ text: z.string(), expiryDate: z.number() });

function parseWarning(data: string | null) {
  return warningSchema.safeParse(parseJson(data)).data;
}
