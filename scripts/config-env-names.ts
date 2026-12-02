#!/usr/bin/env node
/**
 * Prints the variables that the `${NAME}` placeholders in packages/config/src/worker.ts name, one
 * per line. The deploy workflow uploads the GitHub secrets with these names, and no others, to
 * the monitor Worker. Vite's module runner loads the config as the Worker build would, so a
 * config that imports helpers loads too.
 */
import { runnerImport, type InlineConfig } from 'vite';

type ConfigEnv = { configVariableNames: (config: unknown) => string[] };
type WorkerModule = { workerConfig: unknown };

const root = new URL('../', import.meta.url);
const options: InlineConfig = { configFile: false, logLevel: 'silent' };

const { module: configEnv } = await runnerImport<ConfigEnv>(
  new URL('packages/shared/src/config-env.ts', root).href,
  options,
);
const { module: worker } = await runnerImport<WorkerModule>(
  new URL('packages/config/src/worker.ts', root).href,
  options,
);

for (const name of configEnv.configVariableNames(worker.workerConfig)) console.log(name);
