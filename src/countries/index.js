// Registry of country compliance packs. To add a country, create a module that
// exports a pack with: code, name, scheme, authority, currency, taxRates,
// payloadFormat, cancelWindowHours, rules, validate(doc), buildPayload(doc),
// documentReference(doc, payload), then register it here.
const packs = [
  require('./IN').pack,
  require('./KE').pack,
  require('./NG').pack,
  require('./SA').pack,
  require('./AE').pack,
  ...require('./peppol').packs,
];

const byCode = new Map(packs.map((p) => [p.code, p]));

module.exports = {
  getPack: (code) => byCode.get(code),
  listPacks: () => packs.map(({ code, name, scheme, authority, currency, taxRates, payloadFormat, cancelWindowHours, rules }) => ({
    code, name, scheme, authority, currency, taxRates, payloadFormat, cancelWindowHours, rules,
  })),
};
