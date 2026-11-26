// Loads samples/invoices.json and samples/invoices.csv into the database
// through the normal ingestion path, so no API key has to be handled by hand.
// Usage: node scripts/load-samples.js [SOURCE-SYSTEM-ID]
// Start (or restart) the server afterwards; its worker submits queued documents.
const fs = require('node:fs');
const path = require('node:path');
const { loadConfig, ConfigError } = require('../src/config');
const { openDatabase, bootstrap } = require('../src/db');
const { createService } = require('../src/service');
const { createAuthority } = require('../src/authority');

(async () => {
try {
  const config = loadConfig();
  const db = await openDatabase(config);
  await bootstrap(db, config);
  const wanted = process.argv[2];
  const src = wanted
    ? await db.prepare('SELECT id FROM source_systems WHERE id = ? AND active = 1').get(wanted)
    : await db.prepare("SELECT id FROM source_systems WHERE active = 1 ORDER BY managed_by_env DESC, id LIMIT 1").get();
  if (!src) throw new ConfigError(wanted ? `Source system ${wanted} does not exist or is inactive` : 'No active source system: set at least one API_KEY_* in .env');

  const svc = createService(db, { authority: createAuthority(config), retryBaseMs: config.worker.retryBaseMs });
  const dir = path.join(__dirname, '..', 'samples');
  const opts = { sourceSystem: src.id, channel: 'BATCH_UPLOAD', actor: 'load-samples' };
  const report = (name, r) => {
    const refused = r.results.filter((x) => !x.ok);
    console.log(`${name}: ${r.count} documents (batch ${r.batchId}), ${refused.length} refused${refused.length ? ` — ${refused[0].error}` : ''}`);
  };
  report('invoices.json', await svc.ingest(JSON.parse(fs.readFileSync(path.join(dir, 'invoices.json'), 'utf8')).documents, { ...opts, fileName: 'invoices.json' }));
  report('invoices.csv', await svc.ingestCsv(fs.readFileSync(path.join(dir, 'invoices.csv'), 'utf8'), { ...opts, fileName: 'invoices.csv' }));
  console.log(`Loaded as source system ${src.id}.`);
  if (db.close) await db.close();
} catch (e) {
  if (!(e instanceof ConfigError)) throw e;
  console.error(`Cannot load samples: ${e.message}`);
  process.exit(1);
}
})();
