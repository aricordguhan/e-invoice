// Re-reads the stored FTA and buyer MLS pushes with the current parser, and updates in place the
// history details, the FTA data and the validation messages of the documents they belong to.
// No event is added and no status changes.
//   node scripts/reparse-pushes.js --doc <docNumber>   one document
//   node scripts/reparse-pushes.js --all               every document with stored MLS pushes
const { loadConfig, ConfigError } = require('../src/config');
const { openDatabase } = require('../src/db');
const { createService } = require('../src/service');

(async () => {
  try {
    const args = process.argv.slice(2);
    const all = args.includes('--all');
    const docIndex = args.indexOf('--doc');
    const docNumber = docIndex >= 0 ? args[docIndex + 1] : null;
    if (!all && !docNumber) throw new ConfigError('Give --doc <docNumber> or --all');
    const config = loadConfig();
    const db = await openDatabase(config);
    const svc = createService(db, { authority: null, retryBaseMs: config.worker.retryBaseMs });
    const result = await svc.reparsePushes({ docNumber, all });
    console.log(`reparse: ${result.pushes} MLS push(es) read, ${result.documents} document(s) updated, ${result.events} history event(s) rewritten`);
    if (db.close) await db.close();
  } catch (e) {
    if (!(e instanceof ConfigError) && !e.status) throw e;
    console.error(`Failed: ${e.message}`);
    process.exit(1);
  }
})();
