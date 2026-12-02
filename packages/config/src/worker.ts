import type { PullMonitor, WorkerConfig } from '@flarewatch/shared';

/**
 * Lexi homelab. Addresses and the Discord webhook are ${NAME} placeholders: the monitor Worker
 * reads them from its secrets at runtime (see docs/variables.md), so none is in git.
 */

/**
 * Every monitor: GET once a minute, 48 s to answer, target never linked from the page and never
 * shown in an alert.
 */
const every = {
  method: 'GET',
  checkEveryMinutes: 1,
  timeout: 48_000,
  // No expectedCodes: without a list, FlareWatch accepts exactly 200 through 299.
  link: false,
  hideAlertTarget: true,
  downAfterChecks: 3,
} satisfies Partial<PullMonitor>;

/** A service on the Unraid box, reached only through the Workers VPC tunnel, never directly. */
function onLexi(port: number, path: string) {
  return { target: 'http://${LEXI_IP}:' + port + path, checkProxy: 'vpc' } as const;
}

const statusOk = { responseJsonPath: '$.status', responseJsonValue: 'OK' } as const;

export const workerConfig: WorkerConfig = {
  hubLocation: 'enam',
  monitors: [
    {
      ...every,
      id: 'bazarr',
      name: 'Bazarr (Subtitle Manager)',
      ...onLexi(6767, '/api/system/ping'),
      ...statusOk,
    },
    {
      ...every,
      id: 'home-assistant',
      name: 'Home Assistant',
      target: '${HOME_ASSISTANT_URL}',
    },
    {
      ...every,
      id: 'plex',
      name: 'Plex',
      ...onLexi(32400, '/identity'),
    },
    {
      ...every,
      id: 'prowlarr',
      name: 'Prowlarr (Index Manager)',
      ...onLexi(9696, '/ping'),
      ...statusOk,
    },
    {
      ...every,
      id: 'radarr',
      name: 'Radarr (Movie Requests)',
      ...onLexi(7878, '/ping'),
      ...statusOk,
    },
    {
      ...every,
      id: 'relisten',
      name: 'Relisten Radio API',
      target: '${RELISTEN_URL}',
      responseJsonPath: '$.message',
      responseJsonValue: 'OK',
      downAfterChecks: 4,
    },
    {
      ...every,
      id: 'sonarr',
      name: 'Sonarr (TV Show Requests)',
      ...onLexi(8989, '/ping'),
      ...statusOk,
    },
  ],
  notification: {
    webhook: [
      {
        url: '${DISCORD_WEBHOOK_URL}',
        template: 'discord',
      },
    ],
  },
};
