// Sandbox tax authority. It behaves like an asynchronous clearance service:
// a submission returns a ticket, and a later status poll returns the outcome.
//
// Deterministic outcomes so every path can be demonstrated:
//   - document number containing "REJ"  -> rejected by the authority
//   - document number containing "ERR"  -> transport error on submit (retryable)
//   - otherwise accepted, plus a random rejection rate of SIMULATOR_REJECT_RATE
const crypto = require('node:crypto');

function createSandbox({ delayMs = 1500, rejectRate = 0 } = {}) {
  const tickets = new Map();
  return {
    name: 'Sandbox simulator',

    async submit({ country, reference, doc }) {
      if (/ERR/i.test(doc.docNumber)) {
        const e = new Error('Connection to the tax authority timed out (simulated)');
        e.retryable = true;
        throw e;
      }
      const ticket = `TKT-${country}-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
      const rejected = /REJ/i.test(doc.docNumber) || Math.random() < rejectRate;
      tickets.set(ticket, { readyAt: Date.now() + delayMs, rejected, reference, country });
      return { ticket };
    },

    async status({ ticket }) {
      const t = tickets.get(ticket);
      if (!t) return { state: 'REJECTED', messages: [{ code: 'TICKET_UNKNOWN', message: 'Unknown submission ticket' }], raw: { ticket } };
      if (Date.now() < t.readyAt) return { state: 'PENDING', raw: { ticket, status: 'IN_PROCESS' } };
      if (t.rejected) {
        return {
          state: 'REJECTED',
          messages: [{ code: '2150', message: 'Duplicate document or invalid buyer registration (simulated authority rejection)' }],
          raw: { ticket, status: 'REJECTED', errorCode: '2150' },
        };
      }
      const ackNo = String(Date.now()).slice(-12);
      return {
        state: 'ACCEPTED',
        reference: t.reference,
        messages: [{ code: 'OK', message: 'Document accepted' }],
        raw: {
          ticket,
          status: 'ACT',
          AckNo: ackNo,
          AckDt: new Date().toISOString(),
          Irn: t.reference,
          SignedQRCode: Buffer.from(JSON.stringify({ ref: t.reference, ack: ackNo, country: t.country })).toString('base64'),
        },
      };
    },

    async cancel({ reference, reason }) {
      return { state: 'CANCELLED', messages: [{ code: 'OK', message: 'Cancellation accepted' }], raw: { reference, reason, CancelDate: new Date().toISOString() } };
    },
  };
}

module.exports = { createSandbox };
