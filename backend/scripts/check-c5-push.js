// Sends a C5 push (the FTA's TDD receipt) to the SAP DRC push endpoint, the way SAP does,
// and reports what the server answers. Use it to check that the endpoint is reachable and
// that the "SAP responses" page shows a C5 success and a C5 failure.
//
//   node scripts/check-c5-push.js <server URL>              both checks: success, then wrong password
//   node scripts/check-c5-push.js <server URL> --fail-only  only the wrong-password check (stores nothing)
//
//   e.g. node scripts/check-c5-push.js http://localhost:3000
//        node scripts/check-c5-push.js https://your-server.example.com --fail-only
//
// Credentials: DRC_PUSH_USER / DRC_PUSH_PASSWORD from the environment, or from the project's .env.
// They are never printed. The body sent is backend/test/fixtures/real-push-37-tdd_receipt.xml.
// The success check STORES that push on the server (document FDC-EXT-TEST-0016); a repeat run
// is stored as a duplicate. Use --fail-only on a production server if you do not want that.
const fs = require('node:fs');
const path = require('node:path');
const dotenv = require('dotenv');

const FIXTURE = path.join(__dirname, '..', 'test', 'fixtures', 'real-push-37-tdd_receipt.xml');
const ENV_FILE = path.join(__dirname, '..', '..', '.env');

function settings() {
  const fromFile = {};
  if (fs.existsSync(ENV_FILE)) dotenv.config({ path: ENV_FILE, processEnv: fromFile, quiet: true });
  const get = (k) => process.env[k] ?? fromFile[k];
  return { user: get('DRC_PUSH_USER'), password: get('DRC_PUSH_PASSWORD') };
}

async function send(url, authHeader) {
  const body = fs.readFileSync(FIXTURE, 'utf8');
  const started = Date.now();
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml; charset=utf-8', ...(authHeader ? { Authorization: authHeader } : {}) },
      body,
      signal: AbortSignal.timeout(30000),
    });
    const text = await r.text();
    return { status: r.status, ms: Date.now() - started, text };
  } catch (e) {
    return { error: e.cause?.code || e.name || 'ERROR', message: e.cause?.message || e.message, ms: Date.now() - started };
  }
}

const basic = (u, p) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`;
const sapStatus = (text) => /<Status>([^<]*)<\/Status>/.exec(text || '')?.[1] || '-';
const reasonText = (text) => /<Description>([^<]*)<\/Description>/.exec(text || '')?.[1] || (/"error"\s*:\s*"([^"]*)"/.exec(text || '')?.[1]) || '';

function report(title, res, expected) {
  console.log(`\n== ${title}`);
  if (res.error) {
    console.log(`   NOT REACHED: ${res.error} ${res.message} (${res.ms} ms)`);
    console.log('   This is what SAP sees as PUSH_C5_RESP_FAILED when the server cannot be reached:');
    console.log('   check the URL, that the server is running, the firewall and the TLS certificate.');
    return false;
  }
  const status = sapStatus(res.text);
  console.log(`   HTTP ${res.status}  SAP status: ${status}  (${res.ms} ms)${reasonText(res.text) ? `  reason: ${reasonText(res.text)}` : ''}`);
  const ok = expected(res, status);
  console.log(`   ${ok ? 'OK, as expected' : 'UNEXPECTED'}`);
  if (res.status === 503) console.log('   503: DRC_PUSH_USER/DRC_PUSH_PASSWORD (or DRC_PUSH_TOKEN) are not set on the server.');
  if (res.status === 401 && title.startsWith('1')) console.log('   401: the server does not accept these credentials; they must match what SAP is configured with.');
  if (res.status === 400) console.log('   400: the body was refused (too large for DRC_PUSH_MAX_BODY, or unreadable).');
  return ok;
}

(async () => {
  const base = process.argv[2];
  const failOnly = process.argv.includes('--fail-only');
  if (!base || !/^https?:\/\//.test(base)) {
    console.log('Usage: node scripts/check-c5-push.js <server URL, e.g. http://localhost:3000> [--fail-only]');
    process.exit(2);
  }
  const url = `${base.replace(/\/+$/, '')}/api/v1/drc/push`;
  const { user, password } = settings();
  console.log(`Endpoint: ${url}`);
  console.log(`Credentials: ${user ? `user set (${user.length} chars)` : 'DRC_PUSH_USER not set'}, ${password ? 'password set' : 'DRC_PUSH_PASSWORD not set'}`);

  let allOk = true;
  if (!failOnly) {
    if (!user || !password) {
      console.log('\nSkipping the success check: set DRC_PUSH_USER and DRC_PUSH_PASSWORD (environment or .env).');
      allOk = false;
    } else {
      const res = await send(url, basic(user, password));
      allOk = report('1. C5 push with the correct credentials (expect HTTP 200, SUCCESS)', res,
        (r, s) => r.status === 200 && (s === 'SUCCESS' || s === '-')) && allOk;
    }
  }
  const bad = await send(url, basic(user || 'check-user', 'wrong-password-for-check'));
  allOk = report('2. C5 push with a wrong password (expect HTTP 401)', bad, (r) => r.status === 401) && allOk;

  console.log('\nNow open the app: SAP responses > push log (admin). You should see');
  if (!failOnly) console.log('  - a green Success row for the C5 push (Receipt from FTA (C5)), and "Last C5 receipt" updated');
  console.log('  - a red Failed row "bad credentials" for the wrong-password push');
  process.exit(allOk ? 0 : 1);
})();
