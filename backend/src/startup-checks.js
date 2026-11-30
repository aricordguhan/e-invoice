// Warnings printed at start-up for settings that work on a developer machine
// but fail on a managed host. Returns plain sentences; no setting values, so
// nothing secret ends up in the log.
const path = require('node:path');

const APP_DIR = path.resolve(__dirname, '..', '..');

function startupWarnings(config, { appDir = APP_DIR } = {}) {
  const warnings = [];

  // Hostinger replaces the application folder on each deployment; a database
  // inside it is overwritten or lost with it.
  if (config.database?.client !== 'mysql' && config.databasePath && config.databasePath !== ':memory:') {
    const rel = path.relative(appDir, config.databasePath);
    const inside = rel === '' || (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..');
    if (inside) {
      warnings.push(`DATABASE_PATH resolves inside the application folder (${config.databasePath}). `
        + 'Hostinger overwrites that folder on every deployment, so the data can be lost. '
        + 'Set DATABASE_PATH to a file outside the app folder, or use DB_CLIENT=mysql.');
    }
  }

  const missing = [['pushUser', 'DRC_PUSH_USER'], ['pushPassword', 'DRC_PUSH_PASSWORD']]
    .filter(([key]) => !config.drc?.[key]).map(([, name]) => name);
  if (missing.length) {
    warnings.push(`${missing.join(' and ')} not set: SAP DRC pushes to /api/v1/drc/push will be refused (HTTP 503).`);
  }

  return warnings;
}

module.exports = { startupWarnings, APP_DIR };
