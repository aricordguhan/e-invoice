// Marks documents as Discarded, also when they were already sent to SAP DRC
// (the cockpit only allows that before sending). Nothing is sent to DRC; the
// history keeps the old status and the reason. Run while the app is stopped.
//   node scripts/discard.js <document number> [<document number> ...]
const { loadConfig, ConfigError } = require('../src/config');
const { openDatabase } = require('../src/db');

(async () => {
  try {
    const numbers = process.argv.slice(2);
    if (!numbers.length) throw new ConfigError('Give one or more document numbers');
    const db = await openDatabase(loadConfig());
    const now = new Date().toISOString();
    for (const n of numbers) {
      const rows = await db.prepare("SELECT id, status FROM documents WHERE doc_number = ? AND status <> 'DISCARDED'").all(n);
      if (!rows.length) { console.log(`${n}: not found or already discarded`); continue; }
      for (const r of rows) {
        await db.prepare("UPDATE documents SET status = 'DISCARDED', next_poll_at = NULL, updated_at = ? WHERE id = ?").run(now, r.id);
        await db.prepare('INSERT INTO audit_log (document_id, at, actor, event, from_status, to_status, details) VALUES (?,?,?,?,?,?,?)')
          .run(r.id, now, 'admin-script', 'DISCARDED', r.status, 'DISCARDED', JSON.stringify({ reason: 'Removed from the cockpit by request (already sent to SAP DRC; not withdrawn there)' }));
        console.log(`${n}: ${r.status} -> DISCARDED`);
      }
    }
    if (db.close) await db.close();
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    console.error(`Failed: ${e.message}`);
    process.exit(1);
  }
})();
