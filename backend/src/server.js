const { loadConfig, describeConfig, ConfigError } = require('./config');
const { openDatabase, bootstrap } = require('./db');
const { createApp } = require('./app');
const { startupWarnings } = require('./startup-checks');

async function main() {
  const config = loadConfig();
  console.log(describeConfig(config));
  for (const w of startupWarnings(config)) console.warn(`[warning] ${w}`);
  const db = await openDatabase(config);
  console.log(config.database.client === 'mysql'
    ? `[setup] database: MySQL ${config.database.mysql.database} on ${config.database.mysql.host}:${config.database.mysql.port}`
    : `[setup] database: SQLite file ${config.databasePath}`);
  await bootstrap(db, config);
  if (config.authorityMode === 'live') {
    const unset = Object.values(config.connectors).filter((c) => !c.baseUrl).map((c) => `${c.envPrefix}_BASE_URL`);
    console.log(`[setup] AUTHORITY_MODE=live; connectors without a base URL: ${unset.join(', ') || 'none'}`);
  }

  const { app, svc } = createApp({ db, config });
  svc.startWorker(config.worker.intervalMs);
  // Queued documents from before a restart go out now, not after the first timer tick.
  svc.kick();
  const { port, host } = config.server;
  app.listen(port, host, () => console.log(`eDocument Compliance Manager on http://${host}:${port} (authority mode: ${config.authorityMode})`));
}

main().catch((e) => {
  if (e instanceof ConfigError) {
    console.error(`\nCannot start: ${e.message}\n`);
  } else if (e && e.code && /^(ER_|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|PROTOCOL_)/.test(e.code)) {
    // Database connection problems: say what to check, without printing settings.
    console.error(`\nCannot connect to the database (${e.code}): ${e.message}\nCheck DB_HOST, DB_PORT, DB_NAME, DB_USER and DB_PASSWORD, and that your IP is allowed under Hostinger > Databases > External connections.\n`);
  } else {
    console.error(e);
  }
  process.exit(1);
});
