# Variables and secrets in the config

A fork of a public repo is public, and so is `packages/config/src/worker.ts`. To keep private addresses, tokens and webhook URLs out of git, write a `${NAME}` placeholder in the config and give the value to the monitor Worker as a secret:

```ts
export const workerConfig: WorkerConfig = {
  monitors: [
    {
      id: 'sonarr',
      name: 'Sonarr',
      method: 'GET',
      target: 'http://${LEXI_IP}:8989/ping',
      checkProxy: 'vpc',
      expectedCodes: [200],
      responseJsonPath: '$.status',
      responseJsonValue: 'OK',
      link: false,
    },
  ],
  notification: {
    webhook: [{ url: '${DISCORD_WEBHOOK_URL}', template: 'discord' }],
  },
};
```

Then add `LEXI_IP` and `DISCORD_WEBHOOK_URL` as [GitHub secrets](#github-actions-secrets) and push. Placeholders are optional. A config without them works exactly as before.

## How it works

- `${NAME}` takes the whole value (`'${SONARR_URL}'`) or part of one (`'http://${LEXI_IP}:8989/ping'`). One string can hold several: `'${PROTOCOL}://${HOST}:${PORT}/health'`.
- A name starts with a letter or `_` and holds only letters, digits and `_`. Names are case-sensitive.
- `$${` writes a literal `${`. A `$` without braces, such as `$MSG` in a webhook payload, stays as written.
- The monitor Worker resolves placeholders at runtime from its environment: Wrangler `[vars]` and Worker secrets. Nothing is resolved at build time, so no value is ever in a build or in git.
- A value is used exactly as it is. A value that itself holds `${...}` is not read again.
- Numbers, booleans and other values that are not strings keep their type.

Write placeholders in plain `'single'` or `"double"` quotes. In a TypeScript template literal (backticks), `${...}` is TypeScript's own interpolation. To build strings in code, join them:

```ts
const lexi = (port: number, path = '/') => 'http://${LEXI_IP}:' + port + path;

monitors: [
  { id: 'sonarr', name: 'Sonarr', method: 'GET', target: lexi(8989, '/ping'), checkProxy: 'vpc' },
  { id: 'radarr', name: 'Radarr', method: 'GET', target: lexi(7878, '/ping'), checkProxy: 'vpc' },
],
```

## Where placeholders work

Only in the settings a check or an alert uses. The status page shows none of these, and it never resolves a placeholder.

| Where                  | Fields                                                                                                                                                                                          |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A check monitor        | `target`, `headers` values, `body`, `checkProxy`, `confirmVia`, `dnsResolver`, `dnsExpected`, `responseKeyword`, `responseForbiddenKeyword`, `responseHeaderEquals` values, `responseJsonValue` |
| `notification.webhook` | `url`, `headers` values, `options` values, `payload`                                                                                                                                            |
| `notification.email`   | `from`, `to`                                                                                                                                                                                    |

The config check fails a placeholder anywhere else, such as in a monitor's `id`, `name`, `link` or `tooltip`, in a heartbeat monitor, in `monitors` routing lists or in `public.ts`. Those fields reach the status page, so a placeholder there would show as text.

The status page never links to a `target` that holds a placeholder. You don't need `link: false` to keep it private, though it does no harm.

## Examples

A Discord webhook:

```ts
notification: { webhook: { url: '${DISCORD_WEBHOOK_URL}', template: 'discord' } },
```

A service on a private network, checked through [Workers VPC](monitors.md#check-a-private-network-through-workers-vpc):

```ts
{ id: 'nas', name: 'NAS', method: 'TCP_PING', target: '${NAS_IP}:445', checkProxy: 'vpc' }
```

An authentication header, and a token in a query string:

```ts
{
  id: 'api',
  name: 'API',
  method: 'GET',
  target: 'https://api.example.com/health?key=${HEALTH_KEY}',
  headers: { Authorization: 'Bearer ${API_TOKEN}' },
}
```

A Globalping token, and a webhook whose token is in a header:

```ts
checkProxy: 'globalping://${GLOBALPING_TOKEN}?magic=fra',

webhook: {
  url: 'https://ntfy.example.com/alerts',
  template: 'ntfy',
  headers: { Authorization: 'Bearer ${NTFY_TOKEN}' },
},
```

## Set the values

The variables belong to the monitor Worker, `flarewatch-worker`. The status page Worker never needs them.

### GitHub Actions secrets

In your fork, open **Settings > Secrets and variables > Actions** and add a repository secret for each name, or use the GitHub CLI:

```bash
gh secret set LEXI_IP --repo <you>/flarewatch
gh secret set DISCORD_WEBHOOK_URL --repo <you>/flarewatch
```

GitHub stores secret names in upper case, so use upper-case names in the config.

On each deploy, the workflow lists the names your `worker.ts` uses, takes the GitHub secrets with those names and no others, and uploads them to the monitor Worker with the new version (`wrangler deploy --secrets-file`). The new version's first check run already has them. The workflow prints names only, never values, and deletes its copy after the deploy. You don't edit the workflow when you add a variable, up to 20 of them. With more, the deploy stops and says so; add `CONFIG_NAME_n` and `CONFIG_SECRET_n` lines to the workflow's "Collect the secrets" step. The workflow reads each secret by name because GitHub holds any run that reads every secret at once.

- A name with no GitHub secret is left alone. The Worker keeps the value it has, for example one you set with `wrangler secret put`.
- A deploy never deletes a Worker secret. Removing a variable from GitHub or from the config leaves it on the Worker until you delete it with `wrangler secret delete`.
- To rotate a value, update the GitHub secret and run the workflow again (**Actions > CI and Deploy > Run workflow**, or push).
- The workflow never uploads `CLOUDFLARE_*`, `GITHUB_*`, `ACTIONS_*` or `RUNNER_*` names. FlareWatch's own Worker secrets, such as `FLAREWATCH_PROXY_TOKEN` or `HEARTBEAT_SECRET`, are uploaded under their own names as before, and a placeholder can use them too.

### Cloudflare Worker secrets

You can also set a value on the Worker yourself, and leave it out of GitHub:

```bash
vp exec --filter worker -- wrangler secret put LEXI_IP
```

Or in the dashboard, under **Workers & Pages > flarewatch-worker > Settings > Variables and Secrets**, as type **Secret**. A secret set this way survives every deploy. If GitHub also has a secret with that name, the deploy replaces the value with GitHub's.

A value that is not sensitive can go in `[vars]` in `services/worker/wrangler.toml`, but that file is public in a public fork. A plain-text variable added in the dashboard is removed by the next deploy, so use the **Secret** type there.

### Local development

`wrangler dev` reads the monitor Worker's variables from `services/worker/.dev.vars`, which git ignores:

```bash
cp services/worker/.dev.vars.example services/worker/.dev.vars
```

```ini
LEXI_IP=192.168.1.20
DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/...
```

Without a `.dev.vars`, Wrangler reads a `.env` file in the same folder instead, and `CLOUDFLARE_INCLUDE_PROCESS_ENV=true` adds your shell's environment. See [Wrangler's docs on local secrets](https://developers.cloudflare.com/workers/configuration/secrets/#local-development-with-secrets).

## Missing variables and invalid values

CI checks the config without any variable. A field that holds a placeholder is checked once the Worker has the value. Everything else is checked as usual, so a typo in `expectedCodes` or a malformed placeholder like `${LEXI-IP}` still fails CI.

At runtime the Worker resolves the config, then checks the resolved config with the same rules. It never puts an empty string in place of a missing value, and it never checks or alerts a value that fails the rules:

- A monitor whose variable is missing or empty, or whose resolved values break a rule, is not checked. It is recorded as down with an error such as `Config error: environment variable LEXI_IP is not set`, so it shows on the page and alerts like any outage. It recovers on the first check run after you set the value.
- An alert channel that does not resolve is skipped. The others still alert. The Worker logs which one, and why, on every check run.
- A placeholder that names a binding, such as `${VPC}`, is an error too: only text variables and secrets resolve.

Errors name the variable, never its value.

## Migrate from FLAREWATCH_WEBHOOKS

`FLAREWATCH_WEBHOOKS` and `FLAREWATCH_ALERT_EMAILS` keep working, and the Worker alerts their entries as well as the config's. To move a webhook into `worker.ts`:

1. Add a GitHub secret with only the secret part, such as `DISCORD_WEBHOOK_URL`.
2. Add the entry to `notification.webhook` with `url: '${DISCORD_WEBHOOK_URL}'`. The `monitors`, `template` and other fields are now in the config, where CI checks them.
3. Remove the entry from `FLAREWATCH_WEBHOOKS`, or delete the secret from GitHub and the Worker (`vp exec --filter worker -- wrangler secret delete FLAREWATCH_WEBHOOKS`). Until you do, both entries alert.

Placeholders inside `FLAREWATCH_WEBHOOKS` and `FLAREWATCH_ALERT_EMAILS` are not resolved: those secrets are private already.

## Security

- The status page Worker never resolves a placeholder and never gets the values. The page, `/api/data`, badges, the feed, embeds and `/mcp` show the monitor as written, and never link a target with a placeholder.
- The hub stores each monitor as written. Alerts show the target as written, so a Discord message shows `http://${LEXI_IP}:8989/ping`, not the address. Set [`hideAlertTarget: true`](alerts.md#hide-the-target) to leave it out of alerts altogether.
- A check error or certificate warning that holds a resolved value, such as a network error that quotes the URL, is stored and shown with the value put back as its placeholder. The same goes for every Worker log line once the config is resolved, and for **Check now**. URL-encoded and JSON-escaped copies are masked too. Values shorter than 4 characters, such as a port, are not masked.
- Variable names are not secret. They are in your public config.
- Code in `callbacks` gets the monitor as written, with its placeholders, and the Worker's `env`.
- Treat `.dev.vars` like a password file. Git ignores it.
