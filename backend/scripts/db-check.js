// Checks the database connection chosen in .env (DB_CLIENT) and creates the
// tables if they are missing. Prints no passwords.
//   node scripts/db-check.js
const { loadConfig, ConfigError } = require('../src/config');
const { openDatabase } = require('../src/db');

(async () => {
  try {
    const config = loadConfig();
    const where = config.database.client === 'mysql'
      ? `MySQL database ${config.database.mysql.database} on ${config.database.mysql.host}:${config.database.mysql.port} as ${config.database.mysql.user}`
      : `SQLite file ${config.databasePath}`;
    console.log(`Connecting to ${where} ...`);
    const db = await openDatabase(config);
    console.log('OK: connected, tables are ready.');
    for (const t of ['users', 'source_systems', 'documents', 'batches', 'audit_log', 'drc_pushes']) {
      const r = await db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get();
      console.log(`  ${t.padEnd(15)} ${Number(r.n)} rows`);
    }
    if (db.close) await db.close();
  } catch (e) {
    if (e instanceof ConfigError) console.error(`Failed: ${e.message}`);
    else console.error(`Failed (${e.code || 'error'}): ${e.message}\nCheck DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD, and that this computer's IP is allowed under Hostinger > Databases > External connections.`);
    process.exit(1);
  }
})();
