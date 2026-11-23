// Tax-authority connectors. Each connector exposes:
//   submit({ country, payload, format, reference, doc }) -> { ticket }
//   status({ country, ticket })  -> { state: 'PENDING'|'ACCEPTED'|'REJECTED', reference, messages, raw }
//   cancel({ country, reference, reason }) -> { state: 'CANCELLED'|'REJECTED', messages, raw }
// A submit error with `retryable = true` is retried by the worker; any other
// error puts the document in ERROR straight away.
//
// AUTHORITY_MODE=simulator: every country uses a simulator.
// AUTHORITY_MODE=live: a country uses its live connector; countries without one
// fail with a clear, non-retryable error instead of being simulated.
const { createSandbox } = require('./sandbox');
const { createUaeAspConnector } = require('./uae-asp');
const { createDrcConnector } = require('./drc');

function unavailable(country) {
  const fail = async () => {
    throw new Error(`AUTHORITY_MODE=live but no live connector exists for ${country}. Implement one in src/authority/ or set AUTHORITY_MODE=simulator.`);
  };
  return { name: `No live connector (${country})`, submit: fail, status: fail, cancel: fail };
}

function createAuthority(config) {
  const sandbox = createSandbox(config.simulator);
  const uae = createUaeAspConnector({ mode: config.authorityMode, settings: config.connectors.AE, simulator: config.simulator });

  // Live connectors by country code. Add IN (GSP), KE, NG, SA and PEPPOL here
  // when they exist; their settings are in config.connectors.
  const live = { AE: uae };
  // Countries listed in DRC_COUNTRIES are sent through SAP DRC (cloud edition)
  // in live mode, instead of their own connector.
  const drc = createDrcConnector(config.drc);
  for (const c of config.drc.countries) live[c] = drc;
  const simulated = { AE: uae };

  const connectorFor = (country) => (config.authorityMode === 'live'
    ? live[country] || unavailable(country)
    : simulated[country] || sandbox);

  return {
    connectorFor,
    connectorName: (country) => connectorFor(country).name,
    drc,
  };
}

module.exports = { createAuthority };
