import type {
  Announcement,
  CheckSample,
  HeartbeatState,
  Incident,
  LatencySample,
  Maintenance,
} from '../../src/types';

/** What the browser tests start the hub with, keyed by monitor id. */
export type HubFixture = {
  lastUpdate: number;
  startedAt: Record<string, number>;
  incidents: Record<string, Incident[]>;
  latency: Record<string, LatencySample[]>;
  /** Each check monitor's latest checks, oldest first. */
  checks: Record<string, CheckSample[]>;
  heartbeats: Record<string, HeartbeatState>;
  maintenances: Maintenance[];
  announcements: Announcement[];
};
