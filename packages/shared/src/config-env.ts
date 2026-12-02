/**
 * Where the worker config may use `${NAME}` placeholders, and how CI validates a config that
 * holds them. The monitor Worker resolves them at runtime; see services/worker/src/config-env.ts.
 *
 * Placeholders work only in the settings a check or an alert uses. The status page reads none of
 * these, so a resolved value never reaches a visitor: it never resolves anything.
 */
import type { EmailAlert, JsonObject, JsonValue, PullMonitor, Webhook } from './types';
import { hasPlaceholders, malformedPlaceholders, placeholderNames } from './interpolate';
import { isJsonObject } from './utils';

export const MONITOR_ENV_FIELDS = [
  'target',
  'headers',
  'body',
  'checkProxy',
  'confirmVia',
  'dnsResolver',
  'dnsExpected',
  'responseKeyword',
  'responseForbiddenKeyword',
  'responseHeaderEquals',
  'responseJsonValue',
] as const satisfies readonly (keyof PullMonitor)[];

export const WEBHOOK_ENV_FIELDS = [
  'url',
  'headers',
  'options',
  'payload',
] as const satisfies readonly (keyof Webhook)[];

export const EMAIL_ENV_FIELDS = ['from', 'to'] as const satisfies readonly (keyof EmailAlert)[];

const MONITOR_FIELDS = new Set<string>(MONITOR_ENV_FIELDS);
const CHANNEL_FIELDS = {
  webhook: new Set<string>(WEBHOOK_ENV_FIELDS),
  email: new Set<string>(EMAIL_ENV_FIELDS),
};

type Field = {
  /** Where an issue points, as configIssues words it. */
  label: string;
  field: string;
  /** Resolved at runtime; elsewhere a placeholder stays literal text. */
  resolved: boolean;
  value: unknown;
};

function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (isJsonObject(value)) return Object.values(value).flatMap(strings);
  return [];
}

function listed(value: unknown): { entry: unknown; suffix: string }[] {
  if (!Array.isArray(value)) return [{ entry: value, suffix: '' }];
  const entries: unknown[] = value;
  return entries.map((entry, index) => ({ entry, suffix: `.${index}` }));
}

function monitorLabel(monitor: JsonObject, index: number): string {
  const { id } = monitor;
  return `monitor "${typeof id === 'string' && id ? id : `#${index}`}"`;
}

/** Every top-level field of the config's monitors, alert channels and other sections. */
function fields(config: unknown): Field[] {
  if (!isJsonObject(config)) return [];
  return Object.entries(config).flatMap(([section, value]): Field[] => {
    if (section === 'monitors' && Array.isArray(value)) {
      return value.flatMap((monitor, index) =>
        isJsonObject(monitor)
          ? Object.entries(monitor).map(([field, item]) => ({
              label: monitorLabel(monitor, index),
              field,
              resolved: monitor.method !== 'HEARTBEAT' && MONITOR_FIELDS.has(field),
              value: item,
            }))
          : [],
      );
    }
    if (section === 'notification' && isJsonObject(value)) {
      return Object.entries(value).flatMap(([key, item]): Field[] => {
        if (key !== 'webhook' && key !== 'email') {
          return [{ label: 'notification', field: key, resolved: false, value: item }];
        }
        return listed(item).flatMap(({ entry, suffix }) =>
          isJsonObject(entry)
            ? Object.entries(entry).map(([field, part]) => ({
                label: `notification.${key}${suffix}`,
                field,
                resolved: CHANNEL_FIELDS[key].has(field),
                value: part,
              }))
            : [],
        );
      });
    }
    return [{ label: 'config', field: section, resolved: false, value }];
  });
}

function placesFor(label: string): string {
  if (label.startsWith('monitor ')) return MONITOR_ENV_FIELDS.join(', ');
  if (label.startsWith('notification.webhook')) return WEBHOOK_ENV_FIELDS.join(', ');
  if (label.startsWith('notification.email')) return EMAIL_ENV_FIELDS.join(', ');
  return 'the check settings of monitors and in alert channels';
}

/**
 * Placeholders the config cannot use: a malformed one where placeholders resolve, or any in a
 * field that never resolves, such as a name the status page shows.
 */
export function placeholderIssues(config: unknown): string[] {
  return fields(config).flatMap(({ label, field, resolved, value }) =>
    strings(value).flatMap((text) => {
      if (resolved) {
        return malformedPlaceholders(text).map(
          (bad) =>
            `${label}: ${field} has malformed placeholder ${JSON.stringify(bad)}: write \${NAME} with letters, digits and _, or $\${ for a literal \${`,
        );
      }
      const [name] = placeholderNames(text);
      return name === undefined
        ? []
        : [
            `${label}: ${field} cannot use \${${name}}: placeholders work only in ${placesFor(label)}`,
          ];
    }),
  );
}

/** The variables the config's placeholders name, sorted, each once. */
export function configVariableNames(config: unknown): string[] {
  const names = fields(config)
    .filter(({ resolved }) => resolved)
    .flatMap(({ value }) => strings(value).flatMap(placeholderNames));
  return [...new Set(names)].sort();
}

/** A valid value of the field's format, which stands in for text that holds a placeholder. */
function sample(field: string, text: string, method: unknown): string {
  switch (field) {
    case 'target':
      if (method === 'DNS' || method === 'DOMAIN') return 'placeholder.invalid';
      return method === 'TCP_PING' ? 'placeholder.invalid:443' : 'https://placeholder.invalid/';
    case 'checkProxy':
    case 'confirmVia':
      // One per text, so the duplicate and checkProxy-versus-confirmVia checks still compare.
      return `https://placeholder.invalid/${encodeURIComponent(text)}`;
    case 'dnsResolver':
    case 'url':
      return 'https://placeholder.invalid/';
    case 'from':
    case 'to':
      return 'placeholder@placeholder.invalid';
    default:
      return 'placeholder';
  }
}

function replaceStrings(value: JsonValue, replace: (text: string) => string): JsonValue {
  if (typeof value === 'string') return replace(value);
  if (Array.isArray(value)) return value.map((item) => replaceStrings(item, replace));
  if (isJsonObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, replaceStrings(item, replace)]),
    );
  }
  return value;
}

function withSamples(entry: JsonObject, resolved: ReadonlySet<string>): JsonObject {
  return Object.fromEntries(
    Object.entries(entry).map(([field, value]) => [
      field,
      resolved.has(field)
        ? replaceStrings(value, (text) =>
            hasPlaceholders(text) ? sample(field, text, entry.method) : text,
          )
        : value,
    ]),
  );
}

/**
 * The config with each resolved field that holds a placeholder replaced by a valid stand-in.
 * Validating it checks everything that does not depend on a variable; the Worker validates the
 * fields that do once it has resolved them.
 */
export function withPlaceholderSamples(config: JsonObject): JsonObject {
  const { monitors, notification } = config;
  const channels = (value: JsonValue, resolved: ReadonlySet<string>): JsonValue => {
    const withStandIns = (entry: JsonValue) =>
      isJsonObject(entry) ? withSamples(entry, resolved) : entry;
    return Array.isArray(value) ? value.map(withStandIns) : withStandIns(value);
  };
  return {
    ...config,
    ...(Array.isArray(monitors) && {
      monitors: monitors.map((monitor) =>
        isJsonObject(monitor) && monitor.method !== 'HEARTBEAT'
          ? withSamples(monitor, MONITOR_FIELDS)
          : monitor,
      ),
    }),
    ...(isJsonObject(notification) && {
      notification: {
        ...notification,
        ...(notification.webhook !== undefined && {
          webhook: channels(notification.webhook, CHANNEL_FIELDS.webhook),
        }),
        ...(notification.email !== undefined && {
          email: channels(notification.email, CHANNEL_FIELDS.email),
        }),
      },
    }),
  };
}
