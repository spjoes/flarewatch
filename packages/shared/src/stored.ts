/**
 * Guards for data FlareWatch stores or passes between its Workers: the hub's view, maintenance
 * windows, heartbeat state, latency samples and check results. Kept apart from config.ts, whose
 * schemas are built at import time: the status page needs only these, and the bundler drops
 * config.ts from it when nothing there is used.
 */
import * as z from 'zod/mini';
import type {
  Announcement,
  CheckResultWithLocation,
  HeartbeatSignal,
  HeartbeatState,
  HubView,
  LatencySample,
  Maintenance,
} from './types';
import { isNormalizedMaintenance, normalizeMaintenance } from './maintenance';
import { isValidAnnouncement, isVisitorAnnouncement } from './announcement';
import { isJsonObject, isNonEmptyString } from './utils';
import { asTypeGuard, type SchemaOutput } from './schema-output';

/** The record to store: its id and times plus the window as normalizeMaintenance returns it. */
export function toStoredMaintenance(value: unknown, { capped = true } = {}): Maintenance | null {
  if (!isJsonObject(value) || !isNonEmptyString(value.id)) return null;
  const { createdAt, updatedAt } = value;
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return null;
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return null;
  const result = normalizeMaintenance(value, { capped });
  if ('error' in result) return null;
  return { ...result.value, id: value.id, createdAt, updatedAt };
}

/**
 * A stored window, already normalized: one that is not would reach the schedule maths raw. Size
 * caps are not checked, so a window stored before them still loads.
 */
export function isValidMaintenance(value: unknown): value is Maintenance {
  return toStoredMaintenance(value, { capped: false }) !== null && isNormalizedMaintenance(value);
}

const heartbeatRunSchema = z.object({
  at: z.number(),
  outcome: z.enum(['ok', 'late', 'fail', 'miss']),
  startedAt: z.exactOptional(z.number()),
});

const heartbeatSignalShape = {
  lastSuccess: z.exactOptional(z.number()),
  lastFail: z.exactOptional(z.number()),
  lastStart: z.exactOptional(z.number()),
  message: z.exactOptional(z.string()),
  runs: z.exactOptional(z.array(heartbeatRunSchema)),
};

const heartbeatSignalSchema = z.object(heartbeatSignalShape);

const heartbeatStateSchema = z.object({
  ...heartbeatSignalShape,
  status: z.enum(['up', 'late', 'pending', 'running', 'down']),
  deadline: z.exactOptional(z.number()),
  misses: z.exactOptional(z.array(z.number())),
});

const incidentSchema = z.object({
  acked_at: z.exactOptional(z.number()),
  acked_by: z.exactOptional(z.string()),
  start: z.array(z.number()),
  end: z.exactOptional(z.number()),
  error: z.array(z.string()),
});

const latencySampleSchema = z.object({ loc: z.string(), ping: z.number(), time: z.number() });

const checkSampleSchema = z.object({
  time: z.number(),
  ok: z.boolean(),
  ping: z.number(),
  error: z.exactOptional(z.string()),
});

const viewMonitorsSchema = z.record(
  z.string(),
  z.object({
    status: z.enum(['up', 'late', 'pending', 'running', 'down', 'degraded']),
    warning: z.exactOptional(z.string()),
    startedAt: z.exactOptional(z.number()),
    incidents: z.array(incidentSchema),
    latest: z.exactOptional(latencySampleSchema),
    heartbeat: z.exactOptional(heartbeatStateSchema),
    checks: z.exactOptional(z.array(checkSampleSchema)),
  }),
);

const viewSchema = (
  isAnnouncement: (value: unknown) => value is Announcement,
): z.ZodMiniType<SchemaOutput<HubView>> =>
  z.object({
    lastUpdate: z.number(),
    maintenances: z.array(z.custom<Maintenance>(isValidMaintenance)),
    announcements: z.array(z.custom<Announcement>(isAnnouncement)),
    monitors: viewMonitorsSchema,
  });

/** Returns only the known signal fields, so a foreign key in storage cannot override derived state. */
export function parseHeartbeatSignal(value: unknown): HeartbeatSignal | null {
  const result = heartbeatSignalSchema.safeParse(value);
  return result.success ? result.data : null;
}

export function parseHeartbeatState(value: unknown): HeartbeatState | null {
  const result = heartbeatStateSchema.safeParse(value);
  return result.success ? result.data : null;
}

export const isHubView = asTypeGuard<HubView>(viewSchema(isValidAnnouncement));
/** The view a visitor may see, as the location cache holds it: no update names its responder. */
export const isVisitorView = asTypeGuard<HubView>(viewSchema(isVisitorAnnouncement));
export const isLatencySamples = asTypeGuard<LatencySample[]>(z.array(latencySampleSchema));

const checkResultWithLocationSchema: z.ZodMiniType<SchemaOutput<CheckResultWithLocation>> =
  z.object({
    location: z.string(),
    result: z.discriminatedUnion('ok', [
      z.object({
        ok: z.literal(true),
        latency: z.number(),
        warning: z.exactOptional(z.object({ text: z.string(), expiryDate: z.number() })),
        ssl: z.exactOptional(
          z.object({
            expiryDate: z.number(),
            daysUntilExpiry: z.number(),
            issuer: z.exactOptional(z.string()),
            subject: z.exactOptional(z.string()),
          }),
        ),
      }),
      z.object({ ok: z.literal(false), error: z.string(), latency: z.exactOptional(z.number()) }),
    ]),
  });
export const isCheckResultWithLocation = asTypeGuard<CheckResultWithLocation>(
  checkResultWithLocationSchema,
);

export function parseMaintenances(value: unknown): Maintenance[] {
  return Array.isArray(value) ? value.filter(isValidMaintenance) : [];
}
