// Manual test helper for the SAP DRC (cloud edition) connection.
// It never prints the client secret or the access token.
//
//   node scripts/drc-check.js login              check the BTP service key (gets a token)
//   node scripts/drc-check.js export <doc>       write the document's generated file (e.g. PINT AE XML)
//                                                to exports/, for a manual upload in DRC
//   node scripts/drc-check.js send <doc>         send one document to DRC and print DRC's reply
//   node scripts/drc-check.js status <drc-id>    ask DRC for the status of a sent document
//
// <doc> is the app's ID (EDOC-AE-...) or the document number (AE-INV-1001).
// "send" talks to DRC directly and does not change the document in the cockpit;
// use it to see DRC's real replies before switching AUTHORITY_MODE to live.
const fs = require('node:fs');
const path = require('node:path');
const { loadConfig, ConfigError } = require('../src/config');
const { openDatabase } = require('../src/db');
const { createDrcConnector, DrcError } = require('../src/authority/drc');

async function findDoc(config, key) {
  if (!key) throw new ConfigError('Give a document ID (EDOC-AE-...) or document number');
  const db = await openDatabase(config);
  const row = await db.prepare('SELECT * FROM documents WHERE id = ? OR doc_number = ? ORDER BY created_at DESC LIMIT 1').get(key, key);
  if (db.close) await db.close();
  if (!row) throw new ConfigError(`No document ${key} in the database`);
  if (!row.payload) throw new ConfigError(`Document ${row.doc_number} has no generated file yet: it is in status ${row.status}. Fix its validation errors first.`);
  return row;
}

(async () => {
  const [cmd, arg] = process.argv.slice(2);
  try {
    const config = loadConfig();
    const drc = createDrcConnector(config.drc);
    if (cmd === 'login') {
      const r = await drc.checkLogin();
      console.log(`OK: logged in to SAP DRC; token valid for about ${r.expiresInSeconds} s.`);
    } else if (cmd === 'export') {
      const row = await findDoc(config, arg);
      const dir = path.join(__dirname, '..', 'exports');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${row.doc_number.replace(/[^\w.-]+/g, '_')}.${row.payload_format}`);
      fs.writeFileSync(file, row.payload);
      console.log(`Wrote ${file} (${row.country}, ${row.payload_format.toUpperCase()}, status ${row.status}).`);
    } else if (cmd === 'send') {
      const row = await findDoc(config, arg);
      const doc = JSON.parse(row.data);
      const { ticket } = await drc.submit({ country: row.country, payload: row.payload, format: row.payload_format, reference: row.doc_number, doc });
      console.log(`Sent ${row.doc_number}. DRC document ID: ${ticket}`);
      console.log(`Next: node scripts/drc-check.js status ${ticket}`);
    } else if (cmd === 'status') {
      if (!arg) throw new ConfigError('Give the DRC document ID that "send" printed');
      const r = await drc.status({ ticket: arg });
      console.log(`App would show: ${r.state}${r.reference ? ` (reference ${r.reference})` : ''}`);
      console.log(`DRC status field: ${r.raw.drcStatus}`);
      console.log('Full DRC reply:');
      console.log(JSON.stringify(r.raw.drc, null, 2));
    } else {
      console.log('Usage: node scripts/drc-check.js login | export <doc> | send <doc> | status <drc-id>');
      process.exit(1);
    }
  } catch (e) {
    if (!(e instanceof ConfigError || e instanceof DrcError)) throw e;
    console.error(`Failed: ${e.message}`);
    process.exit(1);
  }
})();
