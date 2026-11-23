const { loadConfig, describeConfig, ConfigError } = require('./config');
const { openDb, bootstrap } = require('./db');
const { createApp } = require('./app');

function main() {
  const config = loadConfig();
  console.log(describeConfig(config));
  const db = openDb(config.databasePath);
  bootstrap(db, config);
  if (config.authorityMode === 'live') {
    const unset = Object.values(config.connectors).filter((c) => !c.baseUrl).map((c) => `${c.envPrefix}_BASE_URL`);
    console.log(`[setup] AUTHORITY_MODE=live; connectors without a base URL: ${unset.join(', ') || 'none'}`);
  }

  const { app, svc } = createApp({ db, config });
  svc.startWorker(config.worker.intervalMs);
  const { port, host } = config.server;
  app.listen(port, host, () => console.log(`eDocument Compliance Manager on http://${host}:${port} (authority mode: ${config.authorityMode})`));
}

try {
  main();
} catch (e) {
  if (!(e instanceof ConfigError)) throw e;
  console.error(`\nCannot start: ${e.message}\n`);
  process.exit(1);
}
