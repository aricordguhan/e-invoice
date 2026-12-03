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

  // SAP DRC pushes need one way in: Basic auth (DRC_PUSH_USER and DRC_PUSH_PASSWORD) or the token in the URL (DRC_PUSH_TOKEN).
  const hasBasic = Boolean(config.drc?.pushUser && config.drc?.pushPassword);
  if (!hasBasic && !config.drc?.pushToken) {
    warnings.push('DRC_PUSH_USER and DRC_PUSH_PASSWORD, and DRC_PUSH_TOKEN, are not set: SAP DRC pushes to /api/v1/drc/push will be refused (HTTP 503).');
  }
  // The token alone admits any caller who knows it; the systemid list narrows that to the SAP systems that push.
  if (config.drc?.pushToken && !(config.drc?.pushSystemIds || []).length) {
    warnings.push('DRC_PUSH_SYSTEM_ID is empty: the push token is accepted with any systemid header. '
      + 'Set it to the systemid values SAP DRC sends (comma-separated).');
  }

  return warnings;
}

module.exports = { startupWarnings, APP_DIR };
