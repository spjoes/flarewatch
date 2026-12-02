import {
  EMAIL_ENV_FIELDS,
  MONITOR_ENV_FIELDS,
  WEBHOOK_ENV_FIELDS,
  describePlaceholderIssue,
  interpolate,
  resolvedConfigIssues,
  setLogRedactor,
  type CheckResultWithLocation,
  type EmailAlert,
  type Lookup,
  type Monitor,
  type PlaceholderIssue,
  type Webhook,
  type WorkerConfig,
} from '@flarewatch/shared';
import type { Env } from './env';

/**
 * A resolved value shorter than this stays in text: masking a port or `https` would garble
 * every message and hide nothing.
 */
const MIN_REDACTED_LENGTH = 4;

export type ResolvedConfig = {
  /**
   * The config with its `${NAME}` placeholders resolved. A monitor in `monitorErrors` keeps its
   * configured values and must not be checked. An alert channel that does not resolve is left out.
   */
  config: WorkerConfig;
  /** Monitor id to why it is not checked. Names variables, never their values. */
  monitorErrors: Map<string, string>;
  /** What did not resolve, for the logs. Names variables, never their values. */
  problems: string[];
  /** The text with each resolved value put back as its placeholder. */
  redact: (text: string) => string;
};

type Resolved<T> = { value: T; issues: string[]; used: Map<string, string> };

/**
 * The env's own values only, so a name such as `constructor` is not a variable. Vars and secrets
 * are text; a binding is an object and resolves to an issue.
 */
function envLookup(env: Env): Lookup {
  return (name) => {
    const value: unknown = Object.getOwnPropertyDescriptor(env, name)?.value;
    return value;
  };
}

function describe(issues: PlaceholderIssue[]): string[] {
  return [...new Set(issues.map(describePlaceholderIssue))];
}

/** The entry with placeholders in these fields resolved. Other fields are never read. */
function resolveFields<T extends object>(
  entry: T,
  keys: readonly (keyof T)[],
  lookup: Lookup,
): Resolved<T> {
  const issues: PlaceholderIssue[] = [];
  const used = new Map<string, string>();
  let value = entry;
  for (const key of keys) {
    if (entry[key] === undefined) continue;
    const result = interpolate(entry[key], lookup);
    issues.push(...result.issues);
    for (const [name, text] of result.used) used.set(name, text);
    if (result.value !== entry[key]) value = { ...value, [key]: result.value };
  }
  return { value, issues: describe(issues), used };
}

function listOf<T>(value: T | T[] | undefined): T[] {
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
}

/** Masks each value, and its URL- and JSON-escaped forms, longest first. */
function redactor(used: Map<string, string>): (text: string) => string {
  const pairs = [...used]
    .filter(([, value]) => value.length >= MIN_REDACTED_LENGTH)
    .flatMap(([name, value]) =>
      [...new Set([value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)])].map(
        (form) => [form, `\${${name}}`] as const,
      ),
    )
    .sort(([a], [b]) => b.length - a.length);
  if (pairs.length === 0) return (text) => text;
  return (text) => pairs.reduce((result, [form, mask]) => result.replaceAll(form, mask), text);
}

type Channel<T> = { entry: T; resolved: boolean; issues: string[] };

function resolveChannels<T extends object>(
  value: T | T[] | undefined,
  keys: readonly (keyof T)[],
  lookup: Lookup,
  used: Map<string, string>,
): Channel<T>[] {
  return listOf(value).map((entry) => {
    const result = resolveFields(entry, keys, lookup);
    if (result.issues.length === 0) for (const [name, text] of result.used) used.set(name, text);
    return {
      entry: result.issues.length === 0 ? result.value : entry,
      resolved: result.value !== entry,
      issues: result.issues,
    };
  });
}

/** A list stays a list, empty or not; a single channel that is dropped leaves nothing. */
type KeptChannels<T> = { list?: T | T[] };

/** The channels to alert through, in the shape the config gave them. */
function keptChannels<T>(original: T | T[], channels: Channel<T>[]): KeptChannels<T> {
  const kept = channels.filter(({ issues }) => issues.length === 0).map(({ entry }) => entry);
  if (Array.isArray(original)) return { list: kept };
  return kept[0] === undefined ? {} : { list: kept[0] };
}

/**
 * Resolves the config's placeholders from the Worker's env: its vars and secrets. The resolved
 * config is validated again, since a value can be anything. A monitor that does not resolve or
 * does not validate is not checked; an alert channel is dropped. Values never enter a message.
 */
export function resolveConfigEnv(config: WorkerConfig, env: Env): ResolvedConfig {
  const lookup = envLookup(env);
  const used = new Map<string, string>();
  const monitorErrors = new Map<string, string>();
  const problems: string[] = [];
  const resolvedMonitors = new Set<number>();

  const monitors = config.monitors.map((monitor, index): Monitor => {
    if (monitor.method === 'HEARTBEAT') return monitor;
    const result = resolveFields(monitor, MONITOR_ENV_FIELDS, lookup);
    if (result.issues.length > 0) {
      monitorErrors.set(monitor.id, result.issues.join('; '));
      return monitor;
    }
    if (result.value === monitor) return monitor;
    resolvedMonitors.add(index);
    for (const [name, text] of result.used) used.set(name, text);
    return result.value;
  });

  const notification = config.notification;
  const webhooks = resolveChannels(notification?.webhook, WEBHOOK_ENV_FIELDS, lookup, used);
  const emails = resolveChannels<EmailAlert>(notification?.email, EMAIL_ENV_FIELDS, lookup, used);
  const anyChannel = [...webhooks, ...emails].some(
    ({ resolved, issues }) => resolved || issues.length > 0,
  );
  if (resolvedMonitors.size === 0 && monitorErrors.size === 0 && !anyChannel) {
    return { config, monitorErrors, problems, redact: (text) => text };
  }
  const redact = redactor(used);

  // Only what a resolved value changed: an issue elsewhere was there before and CI reports it.
  const candidate = {
    monitors,
    hubLocation: config.hubLocation,
    notification: notification && {
      ...notification,
      ...(notification.webhook !== undefined && {
        webhook: Array.isArray(notification.webhook)
          ? webhooks.map(({ entry }) => entry)
          : webhooks[0]?.entry,
      }),
      ...(notification.email !== undefined && {
        email: Array.isArray(notification.email)
          ? emails.map(({ entry }) => entry)
          : emails[0]?.entry,
      }),
    },
  };
  for (const { path, message } of resolvedConfigIssues(candidate)) {
    const [section, key, index] = path;
    const text = redact(message);
    if (section === 'monitors' && typeof key === 'number' && resolvedMonitors.has(key)) {
      const monitor = monitors[key];
      if (!monitor || monitorErrors.has(monitor.id)) continue;
      const field = typeof index === 'string' ? `${index}: ` : '';
      monitorErrors.set(monitor.id, `invalid once its placeholders resolve: ${field}${text}`);
    }
    if (section === 'notification' && (key === 'webhook' || key === 'email')) {
      const channels: Channel<Webhook | EmailAlert>[] = key === 'webhook' ? webhooks : emails;
      const channel = channels[typeof index === 'number' ? index : 0];
      if (channel?.resolved && channel.issues.length === 0) {
        channel.issues.push(`invalid once its placeholders resolve: ${text}`);
      }
    }
  }

  for (const [id, error] of monitorErrors)
    problems.push(`monitor "${id}" is not checked: ${error}`);
  const dropped = (label: string, channels: Channel<object>[]) =>
    channels.forEach(({ issues }, index) => {
      if (issues.length > 0)
        problems.push(`notification.${label} ${index + 1} is skipped: ${issues.join('; ')}`);
    });
  dropped('webhook', webhooks);
  dropped('email', emails);

  const resolvedNotification = () => {
    if (!notification) return {};
    const { webhook, email, ...rest } = notification;
    const keptWebhooks = webhook === undefined ? {} : keptChannels(webhook, webhooks);
    const keptEmails = email === undefined ? {} : keptChannels(email, emails);
    return {
      notification: {
        ...rest,
        ...(keptWebhooks.list !== undefined && { webhook: keptWebhooks.list }),
        ...(keptEmails.list !== undefined && { email: keptEmails.list }),
      },
    };
  };

  return {
    config: { ...config, monitors, ...resolvedNotification() },
    monitorErrors,
    problems,
    redact,
  };
}

type CacheEntry = {
  source: WorkerConfig;
  monitors: WorkerConfig['monitors'];
  notification: WorkerConfig['notification'];
  resolved: ResolvedConfig;
};

const cache = new WeakMap<Env, CacheEntry>();

/**
 * resolveConfigEnv, once per env and config. Bindings stay the same for an isolate's life, so
 * the config resolves and validates once, not on every check run. It also masks resolved values
 * in every log line from then on.
 */
export function workerConfigFor(config: WorkerConfig, env: Env): ResolvedConfig {
  const hit = cache.get(env);
  if (
    hit?.source === config &&
    hit.monitors === config.monitors &&
    hit.notification === config.notification
  ) {
    return hit.resolved;
  }
  const resolved = resolveConfigEnv(config, env);
  cache.set(env, {
    source: config,
    monitors: config.monitors,
    notification: config.notification,
    resolved,
  });
  setLogRedactor(resolved.redact);
  return resolved;
}

/** The check with resolved values masked in the text it stores and shows. */
export function redactCheck(
  check: CheckResultWithLocation,
  redact: (text: string) => string,
): CheckResultWithLocation {
  const { result } = check;
  if (!result.ok) {
    const error = redact(result.error);
    return error === result.error ? check : { ...check, result: { ...result, error } };
  }
  if (!result.warning) return check;
  const text = redact(result.warning.text);
  return text === result.warning.text
    ? check
    : { ...check, result: { ...result, warning: { ...result.warning, text } } };
}
