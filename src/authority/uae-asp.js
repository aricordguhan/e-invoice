// UAE: connector to the seller's Accredited Service Provider (ASP).
//
// The UAE uses the Peppol 5-corner model: seller -> seller's ASP (corner 2)
// -> buyer's ASP (corner 3) -> buyer, with both ASPs reporting the tax data to
// the FTA (corner 5). This app is corner 1, so the "authority" it talks to is
// its ASP, never the FTA directly.
//
// Simulator outcomes (same triggers as the sandbox, so every path can be shown):
//   - document number containing "REJ" -> the ASP rejects it with a reason
//   - document number containing "ERR" -> connection error (retried by the worker)
//   - otherwise delivered to the buyer's ASP and reported to the FTA
const crypto = require('node:crypto');
const { PEPPOL_TRN_SCHEME } = require('../countries/ae-config');

const NAME = 'UAE ASP (Peppol 5-corner)';

function createUaeAspConnector({ mode, settings, simulator = {} }) {
  return mode === 'live' ? liveConnector(settings) : simulatedConnector(simulator);
}

function simulatedConnector({ delayMs = 1500, rejectRate = 0 }) {
  const messages = new Map();
  return {
    name: `${NAME} — simulator`,

    async submit({ reference, doc }) {
      if (/ERR/i.test(doc.docNumber)) {
        const e = new Error('Could not reach the ASP endpoint: connection timed out after 30 s (simulated)');
        e.retryable = true;
        throw e;
      }
      const ticket = `ASP-${crypto.randomBytes(8).toString('hex').toUpperCase()}`;
      messages.set(ticket, {
        readyAt: Date.now() + delayMs,
        rejected: /REJ/i.test(doc.docNumber) || Math.random() < rejectRate,
        reference,
        receiver: doc.buyer.taxId ? `${PEPPOL_TRN_SCHEME}:${doc.buyer.taxId}` : null,
      });
      return { ticket };
    },

    async status({ ticket }) {
      const m = messages.get(ticket);
      if (!m) return { state: 'REJECTED', messages: [{ code: 'ASP_UNKNOWN_MESSAGE', message: 'The ASP has no record of this submission' }], raw: { ticket } };
      if (Date.now() < m.readyAt) return { state: 'PENDING', raw: { ticket, status: 'IN_TRANSIT' } };
      if (m.rejected) {
        const why = m.receiver
          ? `the buyer's Peppol participant ID ${m.receiver} is not registered, so no receiving ASP could be found`
          : 'the buyer has no Peppol participant ID (buyer TRN missing), so no receiving ASP could be found';
        return {
          state: 'REJECTED',
          messages: [{ code: 'ASP_RECEIVER_NOT_FOUND', message: `Rejected by the ASP: ${why} (simulated). Check the buyer TRN, or ask the buyer for their Peppol ID.` }],
          raw: { ticket, status: 'REJECTED', errorCode: 'ASP_RECEIVER_NOT_FOUND', receiver: m.receiver },
        };
      }
      return {
        state: 'ACCEPTED',
        reference: m.reference,
        messages: [{ code: 'DELIVERED', message: "Delivered to the buyer's ASP and reported to the FTA (simulated)" }],
        raw: {
          ticket,
          status: 'DELIVERED',
          peppolMessageId: crypto.randomUUID(),
          receiver: m.receiver,
          deliveredAt: new Date().toISOString(),
          ftaReporting: { status: 'REPORTED', reportedAt: new Date().toISOString() },
        },
      };
    },

    // Not reachable from the cockpit: the AE pack disallows cancellation
    // (corrections are made with a credit note).
    async cancel() {
      return { state: 'REJECTED', messages: [{ code: 'NOT_SUPPORTED', message: 'UAE e-invoices cannot be cancelled; issue a credit note' }], raw: {} };
    },
  };
}

function liveConnector(settings) {
  const missing = ['BASE_URL', 'CLIENT_ID', 'CLIENT_SECRET']
    .filter((k) => !settings[{ BASE_URL: 'baseUrl', CLIENT_ID: 'clientId', CLIENT_SECRET: 'clientSecret' }[k]])
    .map((k) => `${settings.envPrefix}_${k}`);
  const notReady = () => {
    const e = new Error(missing.length
      ? `UAE ASP connection is not configured: set ${missing.join(', ')} in .env`
      : 'UAE ASP live connection is not implemented yet (see README, "Connecting to a real UAE ASP")');
    e.retryable = false;
    throw e;
  };

  return {
    name: `${NAME} — live`,
    // TODO(live ASP): implement against your ASP's API. Typically:
    //   1. POST settings.baseUrl + <token path> with clientId/clientSecret
    //      (OAuth2 client credentials) and cache the access token.
    //   2. POST the PINT AE UBL (`payload`) to the ASP's send endpoint with the
    //      sender and receiver participant IDs (0235:<TRN>); return its message
    //      ID as { ticket }. Mark network/5xx errors `retryable = true`.
    //   3. status(): GET the message status; map delivered/reported to
    //      ACCEPTED, validation or delivery failure to REJECTED (with the ASP's
    //      reason), anything else to PENDING.
    async submit() { notReady(); },
    async status() { notReady(); },
    async cancel() { notReady(); },
  };
}

module.exports = { createUaeAspConnector };
