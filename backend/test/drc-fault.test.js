const test = require('node:test');
const assert = require('node:assert/strict');
const { soapFault } = require('../src/authority/drc');

test('soapFault: one message per Schematron rule, text kept with its rule ID', () => {
  const xml = `<soap:Envelope><soap:Body><soap:Fault><faultcode>soap:Server</faultcode>
<faultstring>SCHEMATRON_CHECK_FAILED</faultstring>
<detail><Error><message>[ibr-143-ae] TRN &lt;15 digits</message>
<message>[aligned-ibrp-12] Line VAT &amp; rate differ</message>
<message>PEPPOL-EN16931-R008 Seller endpoint missing</message></Error></detail>
</soap:Fault></soap:Body></soap:Envelope>`;
  const f = soapFault(xml);
  assert.equal(f.faultCode, 'soap:Server');
  assert.equal(f.faultString, 'SCHEMATRON_CHECK_FAILED');
  assert.deepEqual(f.messages.map((m) => m.code), ['ibr-143-ae', 'aligned-ibrp-12', 'PEPPOL-EN16931-R008']);
  assert.equal(f.messages[0].message, '[ibr-143-ae] TRN <15 digits');
  assert.equal(f.messages[1].message, '[aligned-ibrp-12] Line VAT & rate differ');
  assert.equal(f.messages[2].message, 'PEPPOL-EN16931-R008 Seller endpoint missing');
  assert.ok(f.raw.startsWith('<soap:Fault>') && f.raw.endsWith('</soap:Fault>'));
});

test('soapFault: a fault without rule IDs gives one message with the fault string', () => {
  const f = soapFault('<Envelope><Body><Fault><faultcode>Client</faultcode><faultstring>Bad request</faultstring></Fault></Body></Envelope>');
  assert.deepEqual(f.messages, [{ severity: 'error', code: 'Client', message: 'Bad request' }]);
});

test('soapFault: repeated rule messages are listed once', () => {
  const same = '<message>[ibr-1] Same</message>';
  const f = soapFault(`<Fault>${same}${same}</Fault>`);
  assert.equal(f.messages.length, 1);
});

test('soapFault: ordinary replies are not faults', () => {
  assert.equal(soapFault('<ok/>'), null);
  assert.equal(soapFault(''), null);
  assert.equal(soapFault(undefined), null);
});
