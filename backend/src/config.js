// The only place that reads environment variables. .env is loaded once with
// dotenv; real environment variables take precedence over the file. Every other
// module receives the frozen object returned by loadConfig().
const path = require('node:path');
const fs = require('node:fs');
const dotenv = require('dotenv');

// Project root (the folder that holds .env, data/ and certs/), not backend/.
const ROOT = path.join(__dirname, '..', '..');
const MIN_SECRET_LENGTH = 32;

class ConfigError extends Error {}

// Source systems whose API keys are managed in .env rather than in the UI.
const MANAGED_SOURCE_SYSTEMS = [
  { id: 'SAP-S4-PROD', name: 'SAP S/4HANA Production', erpType: 'SAP S/4HANA', envVar: 'API_KEY_SAP_S4_PROD' },
  { id: 'ORACLE-EBS', name: 'Oracle E-Business Suite', erpType: 'Oracle EBS', envVar: 'API_KEY_ORACLE_EBS' },
  { id: 'DYNAMICS-365', name: 'Microsoft Dynamics 365 Finance', erpType: 'Dynamics 365', envVar: 'API_KEY_DYNAMICS_365' },
];

// Tax-authority / service-provider connector settings, by country pack.
const CONNECTOR_VARS = {
  AE: 'UAE_ASP',
  IN: 'INDIA_GSP',
  KE: 'KENYA_ETIMS',
  NG: 'NIGERIA_FIRS',
  SA: 'SAUDI_ZATCA',
  PEPPOL: 'PEPPOL_AP',
};

// Every variable the app understands. Only names are ever logged, never values.
const VARIABLES = [
  'PORT', 'HOST', 'COOKIE_SECURE',
  'JWT_SECRET',
  'ADMIN_USERNAME', 'ADMIN_INITIAL_PASSWORD',
  'DATABASE_PATH',
  'DB_CLIENT', 'DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD', 'DB_SSL',
  'API_KEY_PEPPER',
  ...MANAGED_SOURCE_SYSTEMS.map((s) => s.envVar),
  'AUTHORITY_MODE', 'SIMULATOR_DELAY_MS', 'SIMULATOR_REJECT_RATE',
  'WORKER_INTERVAL_MS', 'RETRY_BASE_MS',
  ...Object.values(CONNECTOR_VARS).flatMap((p) => [`${p}_BASE_URL`, `${p}_CLIENT_ID`, `${p}_CLIENT_SECRET`]),
  'DRC_BASE_URL', 'DRC_TOKEN_URL', 'DRC_CLIENT_ID', 'DRC_CLIENT_SECRET',
  'DRC_COUNTRIES', 'DRC_SUBMIT_PATH', 'DRC_STATUS_PATH', 'DRC_SEND_AS', 'DRC_PROTOCOL', 'DRC_AUTH', 'DRC_CERT_FILE', 'DRC_KEY_FILE',
  'DRC_PUSH_USER', 'DRC_PUSH_PASSWORD', 'DRC_PUSH_TOKEN', 'DRC_PUSH_SYSTEM_ID', 'DRC_PUSH_REPLY', 'DRC_PUSH_DEBUG', 'DRC_PUSH_MAX_BODY',
  'DRC_CATCH_ALL', 'DRC_UUID_MODE', 'DRC_ENVELOPE',
  'PEPPOL_SENDER_ID', 'PEPPOL_RECEIVER_ID',
];

const DEFAULT_ENV_FILE = path.join(ROOT, '.env');

// Reads variables from `env` (defaults to process.env) merged over the .env
// file at `envFile` (pass false to skip the file, as tests do).
function readVariables({ env = process.env, envFile = DEFAULT_ENV_FILE } = {}) {
  const fromFile = {};
  let fileLoaded = false;
  if (envFile && fs.existsSync(envFile)) {
    dotenv.config({ path: envFile, processEnv: fromFile, quiet: true });
    fileLoaded = true;
  }
  const merged = { ...fromFile };
  for (const name of VARIABLES) {
    if (env[name] !== undefined && env[name] !== '') merged[name] = env[name];
  }
  for (const k of Object.keys(merged)) {
    if (typeof merged[k] === 'string') merged[k] = merged[k].trim();
    if (merged[k] === '') delete merged[k];
  }
  return { vars: merged, fileLoaded, envFile: envFile || null };
}

function intVar(vars, name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (vars[name] === undefined) return fallback;
  const n = Number(vars[name]);
  if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(`${name} must be a whole number between ${min} and ${max}`);
  return n;
}

function requireSecret(vars, name) {
  if (!vars[name]) throw new ConfigError(`Missing required setting ${name}. Add it to .env (see .env.example).`);
  if (vars[name].length < MIN_SECRET_LENGTH) throw new ConfigError(`${name} is too short: use at least ${MIN_SECRET_LENGTH} characters (see README, "Generating secrets").`);
  return vars[name];
}

function loadConfig(options = {}) {
  const { vars, fileLoaded, envFile } = readVariables(options);

  const authorityMode = vars.AUTHORITY_MODE || 'simulator';
  if (!['simulator', 'live'].includes(authorityMode)) throw new ConfigError('AUTHORITY_MODE must be "simulator" or "live"');
  if (vars.COOKIE_SECURE !== undefined && !['0', '1'].includes(vars.COOKIE_SECURE)) throw new ConfigError('COOKIE_SECURE must be 0 or 1');
  const rejectRate = vars.SIMULATOR_REJECT_RATE === undefined ? 0 : Number(vars.SIMULATOR_REJECT_RATE);
  if (!(rejectRate >= 0 && rejectRate <= 1)) throw new ConfigError('SIMULATOR_REJECT_RATE must be a number between 0 and 1');

  const drcSendAs = vars.DRC_SEND_AS || 'payload';
  if (!['payload', 'document'].includes(drcSendAs)) throw new ConfigError('DRC_SEND_AS must be "payload" or "document"');
  const drcProtocol = (vars.DRC_PROTOCOL || 'rest').toLowerCase();
  if (!['rest', 'soap'].includes(drcProtocol)) throw new ConfigError('DRC_PROTOCOL must be "rest" or "soap"');
  const drcAuth = (vars.DRC_AUTH || 'secret').toLowerCase();
  if (!['secret', 'x509'].includes(drcAuth)) throw new ConfigError('DRC_AUTH must be "secret" or "x509"');
  const drcCountries = (vars.DRC_COUNTRIES || '').split(',').map((c) => c.trim().toUpperCase()).filter(Boolean);
  if (drcCountries.some((c) => !/^[A-Z]{2}$/.test(c))) throw new ConfigError('DRC_COUNTRIES must be two-letter country codes separated by commas, e.g. AE');

  // How /api/v1/drc/push answers SAP DRC. See the reply modes in app.js (sendDrcReply).
  // response (default): HTTP 200, text/xml, a DcpPushServiceResponse inside the SOAP envelope.
  const DRC_PUSH_REPLY_MODES = ['response', 'soap', 'soap-full', 'envelope', 'empty'];
  const drcPushReply = (vars.DRC_PUSH_REPLY || 'response').toLowerCase();
  if (!DRC_PUSH_REPLY_MODES.includes(drcPushReply)) throw new ConfigError('DRC_PUSH_REPLY must be "response", "soap", "soap-full", "envelope" or "empty"');
  // DRC_PUSH_DEBUG=1 adds the request headers to the [drc push-in] log (secrets stay redacted).
  if (vars.DRC_PUSH_DEBUG !== undefined && !['0', '1'].includes(vars.DRC_PUSH_DEBUG)) throw new ConfigError('DRC_PUSH_DEBUG must be 0 or 1');
  const drcPushDebug = vars.DRC_PUSH_DEBUG === '1';
  // SBDH InstanceIdentifier and UBL cbc:UUID in SOAP mode (testing only; see authority/drc.js).
  const DRC_UUID_MODES = ['hash', 'instance', 'omit'];
  const drcUuidMode = (vars.DRC_UUID_MODE || 'hash').toLowerCase();
  if (!DRC_UUID_MODES.includes(drcUuidMode)) throw new ConfigError('DRC_UUID_MODE must be "hash", "instance" or "omit"');

  // What the outbound submit carries (see authority/drc.js and README):
  //   auto  (default) SBDH only in SOAP mode, as before
  //   sbdh  always wrap the UBL document in a Standard Business Document Header
  //   none  never add an SBDH (SOAP mode still gets the SOAP envelope)
  const DRC_ENVELOPES = ['auto', 'sbdh', 'none'];
  const drcEnvelope = (vars.DRC_ENVELOPE || 'auto').toLowerCase();
  if (!DRC_ENVELOPES.includes(drcEnvelope)) throw new ConfigError('DRC_ENVELOPE must be "auto", "sbdh" or "none"');

  // Peppol participant IDs, ISO 6523 scheme followed by the value (e.g. 0235:1000619393).
  // Optional: when set they are used in the SBDH and must agree with the document.
  const participantId = (name) => {
    const value = vars[name];
    if (value === undefined) return null;
    if (!/^\d{4}:[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) {
      throw new ConfigError(`${name} must be a Peppol participant ID: a four-digit ISO 6523 scheme, a colon and the value (e.g. 0235:1000619393)`);
    }
    return value;
  };
  const peppolSenderId = participantId('PEPPOL_SENDER_ID');
  const peppolReceiverId = participantId('PEPPOL_RECEIVER_ID');

  // Largest push body accepted (express size syntax: 512kb, 5mb, 1048576).
  const drcPushMaxBody = vars.DRC_PUSH_MAX_BODY || '5mb';
  if (!/^\d+(?:\.\d+)?(?:b|kb|mb|gb)?$/i.test(drcPushMaxBody)) {
    throw new ConfigError('DRC_PUSH_MAX_BODY must be a size such as 512kb, 5mb or 1048576');
  }

  // Token in the push URL (/api/v1/drc/push/:token), for SAP pushes that send no Authorization header.
  // Long and random, like the other secrets. Optional list of the systemid values allowed with it.
  if (vars.DRC_PUSH_TOKEN !== undefined && vars.DRC_PUSH_TOKEN.length < MIN_SECRET_LENGTH) {
    throw new ConfigError(`DRC_PUSH_TOKEN is too short: use at least ${MIN_SECRET_LENGTH} characters (see README, "Generating secrets").`);
  }
  const drcPushSystemIds = (vars.DRC_PUSH_SYSTEM_ID || '').split(',').map((v) => v.trim()).filter(Boolean);

  if (vars.DRC_CATCH_ALL !== undefined && !['0', '1'].includes(vars.DRC_CATCH_ALL)) throw new ConfigError('DRC_CATCH_ALL must be 0 or 1');
  const drcCatchAll = vars.DRC_CATCH_ALL === '1';

  const dbPath = vars.DATABASE_PATH || 'data/edoc.db';
  const dbClient = (vars.DB_CLIENT || 'sqlite').toLowerCase();
  if (!['sqlite', 'mysql'].includes(dbClient)) throw new ConfigError('DB_CLIENT must be "sqlite" or "mysql"');
  if (vars.DB_SSL !== undefined && !['0', '1'].includes(vars.DB_SSL)) throw new ConfigError('DB_SSL must be 0 or 1');
  let mysql = null;
  if (dbClient === 'mysql') {
    const need = ['DB_HOST', 'DB_NAME', 'DB_USER', 'DB_PASSWORD'].filter((n) => !vars[n]);
    if (need.length) throw new ConfigError(`DB_CLIENT=mysql needs ${need.join(', ')} in .env`);
    mysql = {
      host: vars.DB_HOST,
      port: intVar(vars, 'DB_PORT', 3306, { min: 1, max: 65535 }),
      database: vars.DB_NAME,
      user: vars.DB_USER,
      password: vars.DB_PASSWORD,
      ssl: vars.DB_SSL === '1',
    };
  }
  const connector = (prefix) => ({
    baseUrl: vars[`${prefix}_BASE_URL`] || null,
    clientId: vars[`${prefix}_CLIENT_ID`] || null,
    clientSecret: vars[`${prefix}_CLIENT_SECRET`] || null,
    envPrefix: prefix,
  });

  const config = {
    server: {
      port: intVar(vars, 'PORT', 3000, { min: 1, max: 65535 }),
      host: vars.HOST || '127.0.0.1',
      cookieSecure: vars.COOKIE_SECURE === '1',
    },
    jwtSecret: requireSecret(vars, 'JWT_SECRET'),
    apiKeyPepper: requireSecret(vars, 'API_KEY_PEPPER'),
    admin: {
      username: vars.ADMIN_USERNAME || 'admin',
      initialPassword: vars.ADMIN_INITIAL_PASSWORD || null,
    },
    databasePath: dbPath === ':memory:' ? dbPath : path.resolve(ROOT, dbPath),
    database: { client: dbClient, mysql },
    managedSourceSystems: MANAGED_SOURCE_SYSTEMS.map((s) => ({ ...s, apiKey: vars[s.envVar] || null })),
    authorityMode,
    simulator: {
      delayMs: intVar(vars, 'SIMULATOR_DELAY_MS', 1500),
      rejectRate,
    },
    worker: {
      intervalMs: intVar(vars, 'WORKER_INTERVAL_MS', 1000, { min: 50 }),
      retryBaseMs: intVar(vars, 'RETRY_BASE_MS', 2000),
    },
    connectors: Object.fromEntries(Object.entries(CONNECTOR_VARS).map(([k, prefix]) => [k, connector(prefix)])),
    // Optional Peppol participant IDs used in the SBDH. null = derive from the document.
    peppol: { senderId: peppolSenderId, receiverId: peppolReceiverId },
    drc: {
      baseUrl: vars.DRC_BASE_URL || null,
      tokenUrl: vars.DRC_TOKEN_URL || null,
      clientId: vars.DRC_CLIENT_ID || null,
      clientSecret: vars.DRC_CLIENT_SECRET || null,
      countries: drcCountries,
      submitPath: vars.DRC_SUBMIT_PATH || null,
      statusPath: vars.DRC_STATUS_PATH || null,
      sendAs: drcSendAs,
      protocol: drcProtocol,
      auth: drcAuth,
      certFile: vars.DRC_CERT_FILE ? path.resolve(ROOT, vars.DRC_CERT_FILE) : null,
      keyFile: vars.DRC_KEY_FILE ? path.resolve(ROOT, vars.DRC_KEY_FILE) : null,
      // Basic-auth user and password that the BTP destination uses to push
      // validation errors and status messages to /api/v1/drc/push.
      pushUser: vars.DRC_PUSH_USER || null,
      pushPassword: vars.DRC_PUSH_PASSWORD || null,
      pushToken: vars.DRC_PUSH_TOKEN || null,
      pushSystemIds: drcPushSystemIds,
      pushReply: drcPushReply,
      pushDebug: drcPushDebug,
      pushMaxBody: drcPushMaxBody,
      envelope: drcEnvelope,
      uuidMode: drcUuidMode,
      // Also on the connector settings (createDrcConnector(config.drc)).
      peppolSenderId,
      peppolReceiverId,
      // Diagnostic catch-all for unhandled requests (see drc-catch.js). Off unless DRC_CATCH_ALL=1.
      catchAll: drcCatchAll,
    },
    meta: {
      envFile,
      envFileLoaded: fileLoaded,
      set: VARIABLES.filter((n) => vars[n] !== undefined),
      notSet: VARIABLES.filter((n) => vars[n] === undefined),
    },
  };
  return deepFreeze(config);
}

// The first-run admin password is only needed when the users table is empty,
// which is known after the database is opened.
function requireInitialAdminPassword(config) {
  const pw = config.admin.initialPassword;
  if (!pw) throw new ConfigError('Missing required setting ADMIN_INITIAL_PASSWORD: no users exist yet, so it is needed to create the first admin user. Add it to .env.');
  if (pw.length < 12) throw new ConfigError('ADMIN_INITIAL_PASSWORD is too short: use at least 12 characters.');
  return pw;
}

// One log line listing variable names only, never values.
function describeConfig(config) {
  const src = config.meta.envFileLoaded ? `.env loaded from ${config.meta.envFile}` : 'no .env file found; using environment variables only';
  return [
    `[config] ${src}`,
    `[config] set: ${config.meta.set.join(', ') || '(none)'}`,
    `[config] not set: ${config.meta.notSet.join(', ') || '(none)'}`,
  ].join('\n');
}

function deepFreeze(o) {
  for (const v of Object.values(o)) if (v && typeof v === 'object') deepFreeze(v);
  return Object.freeze(o);
}

module.exports = { loadConfig, requireInitialAdminPassword, describeConfig, ConfigError, VARIABLES, MANAGED_SOURCE_SYSTEMS };
