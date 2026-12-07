// The reply to a SAP DRC push, checked against SAP's own contract: the DCPPUSHSERVICE WSDL of an
// SAP ECC system (test/fixtures/dcppushservice.wsdl; host name and application ID removed).
//
// What the WSDL says about the reply (DcpPushServiceResponse):
//   - root element DcpPushServiceResponse in urn:sap-com:document:sap:soap:functions:mc-style
//   - no elementFormDefault, so the child elements are NOT namespace-qualified
//   - children, all required, in this order: ExternalResponse (base64Binary),
//     Message (Code char50, Description string), Status (char20)
//   - SOAP 1.1 binding (document/literal) over HTTP; a SOAP 1.2 binding also exists
// The checks here read those rules from the WSDL itself, so a changed contract fails the test.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { drcResponseXml } = require('../src/app');

const WSDL = fs.readFileSync(path.join(__dirname, 'fixtures', 'dcppushservice.wsdl'), 'utf8');
const TNS = 'urn:sap-com:document:sap:soap:functions:mc-style';
const SOAP11 = 'http://schemas.xmlsoap.org/soap/envelope/';

// The element names of a sequence in the WSDL's schema, in order.
function sequenceOf(xml, opening) {
  const start = xml.indexOf(opening);
  assert.ok(start >= 0, `WSDL has no ${opening}`);
  const seq = /<xsd:sequence>([\s\S]*?)<\/xsd:sequence>/.exec(xml.slice(start));
  return [...seq[1].matchAll(/<xsd:element name="([^"]+)"([^>]*)\/>/g)].map((m) => ({ name: m[1], optional: /minOccurs="0"/.test(m[2]) }));
}
// The direct child element names of an element in a reply (no namespace prefix expected).
function childrenOf(xml, name) {
  const inner = new RegExp(`<(?:[\\w-]+:)?${name}\\b[^>]*>([\\s\\S]*)</(?:[\\w-]+:)?${name}>`).exec(xml)[1];
  const names = [];
  let depth = 0;
  for (const m of inner.matchAll(/<(\/?)([\w:-]+)[^>]*?(\/?)>/g)) {
    if (m[1]) { depth--; continue; }
    if (depth === 0) names.push(m[2]);
    if (!m[3]) depth++;
  }
  return names;
}

const replies = {
  success: drcResponseXml({ status: 'SUCCESS' }),
  'failure (not stored)': drcResponseXml({ status: 'FAILURE', code: 'ERROR', description: 'The push could not be stored; please send it again' }),
};

test('the WSDL is the DCPPUSHSERVICE contract with a SOAP 1.1 document/literal binding', () => {
  assert.match(WSDL, new RegExp(`targetNamespace="${TNS}"`));
  assert.match(WSDL, /<wsdl:service name="DCPPUSHSERVICE">/);
  assert.match(WSDL, /<soap:binding transport="http:\/\/schemas\.xmlsoap\.org\/soap\/http" style="document"\/>/);
  assert.doesNotMatch(WSDL, /<xsd:schema[^>]*elementFormDefault="qualified"/, 'children would have to be qualified');
});

for (const [label, xml] of Object.entries(replies)) {
  test(`reply (${label}) matches DcpPushServiceResponse in the WSDL`, () => {
    // SOAP 1.1 envelope, root element in the service namespace.
    assert.match(xml, new RegExp(`^<soap:Envelope xmlns:soap="${SOAP11.replace(/\//g, '\\/')}"><soap:Body>`));
    assert.match(xml, new RegExp(`<n0:DcpPushServiceResponse xmlns:n0="${TNS}">`));

    const expected = sequenceOf(WSDL, '<xsd:element name="DcpPushServiceResponse">');
    assert.deepEqual(childrenOf(xml, 'DcpPushServiceResponse'), expected.map((e) => e.name), 'children, order, unqualified');
    assert.ok(expected.every((e) => !e.optional), 'every child is required, so every child must be sent');

    const message = sequenceOf(WSDL, '<xsd:complexType name="DcsMessage">');
    assert.deepEqual(childrenOf(xml, 'Message'), message.map((e) => e.name));

    // Length limits from the WSDL: Status char20, Code char50; ExternalResponse is base64 (empty is valid).
    const status = /<Status>([^<]*)<\/Status>/.exec(xml)[1];
    const code = /<Code>([^<]*)<\/Code>/.exec(xml)[1];
    assert.ok(status.length > 0 && status.length <= 20);
    assert.ok(code.length <= 50);
    assert.match(/<ExternalResponse>([^<]*)<\/ExternalResponse>/.exec(xml)[1], /^[A-Za-z0-9+/=]*$/);
  });
}
