// Processes stored SAP DRC pushes again (e.g. after an app update), without DRC
// having to send them again. Nothing is sent to DRC.
//   node scripts/drc-replay.js <document number>   replay the pushes for one document, oldest first
//   node scripts/drc-replay.js --all               replay every stored push, oldest first
//   node scripts/drc-replay.js --response-only     only poll for missing responses (never submits)
//   node scripts/drc-replay.js --response-only <document number>
const { loadConfig, ConfigError } = require('../src/config');
const { openDatabase } = require('../src/db');
const { createService } = require('../src/service');
const { createAuthority } = require('../src/authority');

(async () => {
  try {
    const arg = process.argv[2];
    const docArg = process.argv[3];
    if (!arg) throw new ConfigError('Give a document number (e.g. NIACARE-EXT-TEST-0003), --all or --response-only');
    const config = loadConfig();
    const db = await openDatabase(config);
    const svc = createService(db, { authority: createAuthority(config), retryBaseMs: config.worker.retryBaseMs });

    // Response-only: re-fetch the response for submitted documents. This never submits.
    if (arg === '--response-only') {
      const rows = docArg
        ? await db.prepare("SELECT id, doc_number FROM documents WHERE doc_number = ? AND status = 'SUBMITTED'").all(docArg)
        : await db.prepare("SELECT id, doc_number FROM documents WHERE status = 'SUBMITTED' ORDER BY updated_at LIMIT 200").all();
      if (!rows.length) throw new ConfigError('No submitted documents with a response to fetch');
      for (const r of rows) {
        try {
          const out = await svc.retryResponse(r.id, 'drc-replay');
          console.log(`document ${r.doc_number}: response ${out.status} (authority ${out.authority})`);
        } catch (e) {
          console.log(`document ${r.doc_number}: response retry failed: ${e.message}`);
        }
      }
      if (db.close) await db.close();
      return;
    }

    const rows = (await db.prepare('SELECT id, content_type, body FROM drc_pushes ORDER BY id').all())
      .filter((r) => arg === '--all' || r.body.includes(`<DocumentId>${arg}</DocumentId>`) || r.body.includes(arg));
    if (!rows.length) throw new ConfigError(`No stored DRC pushes for ${arg}`);
    for (const r of rows) {
      const out = await svc.recordDrcPush({ body: r.body, contentType: r.content_type, existingId: r.id });
      const action = (/<Action>([^<]*)</.exec(r.body) || [])[1];
      const type = (/<DocumentType>([^<]*)</.exec(r.body) || [])[1];
      const doc = out.documentId ? await db.prepare('SELECT doc_number, status FROM documents WHERE id = ?').get(out.documentId) : null;
      console.log(`push ${r.id}: ${action} ${type} -> ${doc ? `${doc.doc_number} now ${doc.status}` : 'no matching document'}`);
    }
    if (db.close) await db.close();
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    console.error(`Failed: ${e.message}`);
    process.exit(1);
  }
})();
