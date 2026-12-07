// Presentation helpers: reading a SAP DRC push, the label a push gets in the
// cockpit, pretty-printed XML, and the HTML display copy of an invoice.
// Pure functions: no I/O, no database.

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

// Reads a DcpPushService call: Action, DocumentType, and the base64 Content
// decoded to the business XML inside it (receipts, MLS, errors, the TDD).
function parsePush(body) {
  const tag = (name, src = body) => (new RegExp(`<(?:\\w+:)?${name}>([\\s\\S]*?)</(?:\\w+:)?${name}>`).exec(src) || [])[1];
  const raw = tag('Content');
  let content = '';
  if (raw) {
    try { content = Buffer.from(raw.replace(/\s+/g, ''), 'base64').toString('utf8'); } catch { content = ''; }
  }
  const root = /<((?:\w+:)?[\w.-]+)/.exec(content.replace(/<\?xml[^>]*\?>/, ''));
  return {
    action: tag('Action') || null,
    documentType: tag('DocumentType') || null,
    content,
    root: root ? root[1].replace(/^\w+:/, '') : null,
    sender: (/<cac:SenderParty>[\s\S]*?<cbc:EndpointID[^>]*>([^<]*)</.exec(content) || [])[1] || '',
    responseCode: (/<cbc:ResponseCode>([^<]*)</.exec(content) || [])[1] || '',
    receiptFrom: (/<(?:\w+:)?Receipt[\s>][\s\S]*?<From>([^<]*)<\/From>/.exec(content) || [])[1] || null,
  };
}

// The label a push shows in the cockpit ("label") and its short code for file names ("short").
function drcPushLabel(info) {
  const code = info.responseCode || '?';
  if (/ERR/i.test(info.action || '') || /<(?:\w+:)?Error[\s>]/.test(info.content || '')) {
    return { short: 'ERROR', label: 'Error document' };
  }
  if (/MessageLevelResponse/i.test(info.documentType || '') || /<(?:\w+:)?ApplicationResponse\b/.test(info.content || '')) {
    // FTA (0242:000773) answers the TDD; SAP's MLS reports the delivery to the buyer.
    if (/^000773/.test(info.sender || '')) return { short: `FTA-${code}`, label: `FTA response – ${code}` };
    return { short: `DELIVERY-${code}`, label: `Delivery to buyer – ${code}` };
  }
  if (info.receiptFrom === 'C5') return { short: 'RECEIPT-C5', label: 'Receipt from FTA (C5)' };
  if (info.receiptFrom === 'C3') return { short: 'RECEIPT-C3', label: 'Receipt from buyer access point (C3)' };
  if (/^(Invoice|CreditNote)$/.test(info.root || '') || /^Invoice$/i.test(info.documentType || '')) {
    return { short: 'TDD', label: 'Tax Data Document' };
  }
  return { short: 'DRC', label: 'SAP DRC message' };
}

// "4711_TDD.xml": the document number, made safe for a file name, and the short code.
function safeFileBase(name) {
  return String(name).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120) || 'document';
}

function attachmentFileName(docNumber, short) {
  return `${safeFileBase(docNumber)}_${short}.xml`;
}

// A page that shows one XML text, escaped, for reading in the browser.
function xmlViewPage(label, pretty) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(label)}</title>
<style>body{font-family:system-ui,Arial,sans-serif;margin:16px;color:#1d1d1f}h1{font-size:18px}
pre{background:#f6f6f8;border:1px solid #ddd;border-radius:6px;padding:12px;overflow:auto;font:13px/1.45 ui-monospace,Consolas,monospace;white-space:pre}</style>
</head><body><h1>${escapeHtml(label)}</h1><pre>${escapeHtml(pretty)}</pre></body></html>`;
}

// Indents XML for reading. Elements with one text child stay on one line.
function prettyXml(xml) {
  const tokens = String(xml || '').replace(/>\s+</g, '><').match(/<[^>]+>|[^<]+/g) || [];
  const out = [];
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const pad = '  '.repeat(depth);
    if (!t.startsWith('<')) {
      if (t.trim()) out.push(pad + t.trim());
    } else if (t.startsWith('</')) {
      depth = Math.max(0, depth - 1);
      out.push('  '.repeat(depth) + t);
    } else if (t.startsWith('<?') || t.startsWith('<!') || /\/>$/.test(t)) {
      out.push(pad + t);
    } else if (tokens[i + 1] && !tokens[i + 1].startsWith('<') && tokens[i + 2] && tokens[i + 2].startsWith('</')) {
      out.push(pad + t + tokens[i + 1].trim() + tokens[i + 2]);
      i += 2;
    } else {
      out.push(pad + t);
      depth++;
    }
  }
  return out.join('\n');
}

const DOC_TITLES = { INV: 'Tax invoice', CRN: 'Credit note', DBN: 'Debit note' };

// The display copy of an invoice (the normalized document, as stored). Every
// value goes through escapeHtml; the UBL XML that was sent stays the record.
function renderInvoiceHtml(doc, { id = '', status = '' } = {}) {
  const e = escapeHtml;
  const money = (n) => (Number.isFinite(Number(n)) ? Number(n).toFixed(2) : '0.00');
  const cur = e(doc.currency || '');
  const partyBlock = (p, heading) => {
    const a = p.address || {};
    const addr = [a.line1, a.city, a.state, a.postalCode, a.country].filter(Boolean).map(e).join(', ');
    return `<section class="party"><h3>${e(heading)}</h3>
      <p><strong>${e(p.name)}</strong></p>
      ${p.taxId ? `<p>TRN / tax ID: <span class="mono">${e(p.taxId)}</span></p>` : ''}
      ${p.endpointId ? `<p>Peppol endpoint: <span class="mono">${e(p.endpointId)}</span></p>` : ''}
      ${addr ? `<p>${addr}</p>` : ''}</section>`;
  };
  const lines = (doc.lines || []).map((l, i) => `<tr>
      <td>${i + 1}</td>
      <td>${e(l.description)}${l.itemCode ? `<br><span class="muted">Item ${e(l.itemCode)}</span>` : ''}</td>
      <td class="num">${e(l.quantity)} ${e(l.unit || '')}</td>
      <td class="num">${money(l.unitPrice)}</td>
      <td class="num">${money(l.netAmount)}</td>
      <td class="num">${e(l.taxRate)}% ${e(l.vatCategory || '')}</td>
      <td class="num">${money(l.taxAmount)}</td></tr>`).join('');
  const vat = new Map();
  for (const l of doc.lines || []) {
    const key = `${l.taxRate}|${l.vatCategory || ''}`;
    const v = vat.get(key) || { rate: l.taxRate, category: l.vatCategory || '', taxable: 0, tax: 0 };
    v.taxable += Number(l.netAmount) || 0;
    v.tax += Number(l.taxAmount) || 0;
    vat.set(key, v);
  }
  const vatRows = [...vat.values()].map((v) => `<tr><td>${e(v.category || '—')}</td><td class="num">${e(v.rate)}%</td>
      <td class="num">${money(v.taxable)}</td><td class="num">${money(v.tax)}</td></tr>`).join('');
  const pay = doc.payment && (doc.payment.meansCode || doc.payment.iban || doc.payment.bic)
    ? `<section><h3>Payment</h3>${doc.payment.meansCode ? `<p>Payment means code: <span class="mono">${e(doc.payment.meansCode)}</span></p>` : ''}
       ${doc.payment.iban ? `<p>IBAN: <span class="mono">${e(doc.payment.iban)}</span></p>` : ''}
       ${doc.payment.bic ? `<p>BIC: <span class="mono">${e(doc.payment.bic)}</span></p>` : ''}</section>`
    : '';
  const title = DOC_TITLES[doc.docType] || 'Invoice';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${e(title)} ${e(doc.docNumber)}</title>
<style>
  body { font-family: system-ui, Arial, sans-serif; color: #1d1d1f; margin: 0; padding: 24px; background: #fff; }
  .sheet { max-width: 860px; margin: 0 auto; }
  h1 { font-size: 22px; margin: 0 0 4px; } h3 { font-size: 13px; text-transform: uppercase; color: #555; margin: 0 0 6px; }
  .head { display: flex; justify-content: space-between; gap: 16px; border-bottom: 2px solid #1d1d1f; padding-bottom: 12px; }
  .parties { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; margin: 20px 0; }
  .party p { margin: 2px 0; }
  table { width: 100%; border-collapse: collapse; margin: 12px 0; font-size: 14px; }
  th, td { border-bottom: 1px solid #ddd; padding: 6px 8px; text-align: left; vertical-align: top; }
  th { background: #f4f4f6; font-weight: 600; }
  .num { text-align: right; white-space: nowrap; }
  .totals { margin-left: auto; width: 320px; }
  .totals td { border: 0; } .totals .grand td { font-weight: 700; border-top: 2px solid #1d1d1f; }
  .mono { font-family: ui-monospace, Consolas, monospace; } .muted { color: #666; font-size: 12px; }
  footer { margin-top: 24px; color: #666; font-size: 12px; }
  @media print { body { padding: 0; } }
  @media (max-width: 600px) { .parties { grid-template-columns: 1fr; } .totals { width: 100%; } }
</style></head>
<body><div class="sheet">
<div class="head"><div><h1>${e(title)}</h1><div class="mono">${e(doc.docNumber)}</div>
  ${doc.references?.originalDocNumber ? `<div class="muted">Original invoice ${e(doc.references.originalDocNumber)}</div>` : ''}</div>
  <div class="num"><div>Issue date: ${e(doc.issueDate)}${doc.issueTime ? ` ${e(doc.issueTime)}` : ''}</div>
  ${doc.dueDate ? `<div>Due date: ${e(doc.dueDate)}</div>` : ''}<div>Currency: ${cur}</div>
  ${doc.transactionType ? `<div>Transaction type: ${e(doc.transactionType)}</div>` : ''}</div></div>
<div class="parties">${partyBlock(doc.seller || {}, 'Seller')}${partyBlock(doc.buyer || {}, 'Buyer')}</div>
<table><thead><tr><th>#</th><th>Description</th><th class="num">Qty</th><th class="num">Unit price</th>
  <th class="num">Net</th><th class="num">VAT</th><th class="num">VAT amount</th></tr></thead>
  <tbody>${lines}</tbody></table>
<table class="totals"><tbody>
  <tr><td>Net total</td><td class="num">${money(doc.totals?.net)} ${cur}</td></tr>
  <tr><td>VAT total</td><td class="num">${money(doc.totals?.tax)} ${cur}</td></tr>
  <tr class="grand"><td>Total incl. VAT</td><td class="num">${money(doc.totals?.gross)} ${cur}</td></tr>
</tbody></table>
<section><h3>VAT summary</h3><table><thead><tr><th>Category</th><th class="num">Rate</th>
  <th class="num">Taxable amount</th><th class="num">VAT</th></tr></thead><tbody>${vatRows}</tbody></table></section>
${pay}
<footer>Display copy${id ? ` of ${e(id)}` : ''}${status ? ` · status ${e(status)}` : ''}. The UBL XML sent to the authority is the record.</footer>
</div></body></html>`;
}

// ---- SAP DRC push: full read, kind and MLS -----------------------------------

// Element text, namespace-tolerant: <cbc:ID>, <ID> and <ns1:ID> all match "ID".
// Returns the first match or null. The element is matched by local name only.
const localText = (name, src) => {
  const m = new RegExp(`<(?:[\\w.-]+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?${name}>`).exec(src || '');
  return m ? m[1].trim() : null;
};
// All blocks of one element (by local name), as their inner XML.
const localBlocks = (name, src) => [...String(src || '').matchAll(new RegExp(`<(?:[\\w.-]+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?${name}>`, 'g'))].map((m) => m[1]);

// The business XML inside a DcpPushService <Content>: base64, possibly split over lines.
function decodePushContent(raw) {
  if (!raw) return '';
  try { return Buffer.from(String(raw).replace(/\s+/g, ''), 'base64').toString('utf8'); } catch { return ''; }
}

// Kinds of push, as stored in drc_pushes.kind and shown in the Attachments tab.
const PUSH_KIND = {
  DELIVERY_RECEIPT: 'Delivery receipt',
  TDD_RECEIPT: 'TDD receipt',
  BUYER_MLS: 'Buyer MLS',
  FTA_MLS: 'FTA MLS',
  INCOMING_INVOICE: 'Incoming invoice',
  ERROR: 'Error document',
  UNKNOWN: 'SAP DRC message',
};
const FTA_SENDER = /^000773/;

// Reads one DcpPushService call completely: the fields used for matching, the decoded
// business XML, its size and the kind of message. Works on the body as SAP sends it.
function readPush(body) {
  const xml = String(body || '');
  const action = localText('Action', xml);
  const documentType = localText('DocumentType', xml);
  const documentId = localText('DocumentId', xml);
  const documentName = localText('DocumentName', xml);
  const content = decodePushContent(localText('Content', xml));
  const info = {
    action, documentType, documentId, documentName, content,
    bytes: Buffer.byteLength(content, 'utf8'),
    root: (/<((?:[\w.-]+:)?[\w.-]+)/.exec(content.replace(/<\?xml[^>]*\?>/, '')) || [])[1]?.replace(/^[\w.-]+:/, '') || null,
    sender: (/<(?:[\w.-]+:)?SenderParty\b[^>]*>[\s\S]*?<(?:[\w.-]+:)?EndpointID[^>]*>([^<]*)</.exec(content) || [])[1] || '',
    receiptFrom: (/<(?:[\w.-]+:)?Receipt[\s>][\s\S]*?<(?:[\w.-]+:)?From>([^<]*)<\/(?:[\w.-]+:)?From>/.exec(content) || [])[1] || null,
  };
  // Correlation keys, in the order matchDocument tries them (see service.js):
  //   invoiceUuid   cbc:UUID of the invoice the message is about, when the content carries it
  //   instanceId    SBDH InstanceIdentifier (SAP also puts it in DocumentName)
  //   organizationId / supplierTin  the sender's Peppol participant (0235:<TRN>)
  //   sapMessageId  the ID SAP gave the push, when present (else the body hash dedupes)
  info.invoiceUuid = localText('UUID', content) || null;
  info.instanceId = localText('InstanceIdentifier', content) || documentName || null;
  info.organizationId = localText('OrganizationId', xml) || localText('AltPartnerId', xml) || null;
  info.supplierTin = info.organizationId || supplierTinOf(content);
  info.sapMessageId = localText('MessageId', xml) || localText('MessageID', xml) || null;
  // The participant whose business system the push is for (our seller participant for our own
  // outgoing documents; the buyer's participant for buyer-side pushes), and the envelope receiver.
  info.altPartnerId = localText('AltPartnerId', xml) || null;
  info.receiverId = localText('ReceiverId', xml) || null;
  info.kind = classifyPush(info);
  return info;
}

// The seller's tax ID / endpoint in a UBL invoice: AccountingSupplierParty's
// PartyTaxScheme CompanyID, or its EndpointID when no CompanyID is present.
function supplierTinOf(xml) {
  const party = localBlocks('AccountingSupplierParty', xml)[0] || '';
  return localText('CompanyID', party) || localText('EndpointID', party) || null;
}

// Kind of a push: from the action and document type first, then from the content.
function classifyPush(info) {
  const action = info.action || '';
  const type = info.documentType || '';
  const content = info.content || '';
  if (/ERR/i.test(action) || /<(?:[\w.-]+:)?Error[\s>]/.test(content)) return 'ERROR';
  if (/MessageLevelResponse/i.test(type) || /<(?:[\w.-]+:)?ApplicationResponse\b/.test(content)) {
    return FTA_SENDER.test(info.sender || '') ? 'FTA_MLS' : 'BUYER_MLS';
  }
  if (/^CREATE$/i.test(action) && (/^Invoice$/i.test(type) || /^(Invoice|CreditNote)$/.test(info.root || ''))) return 'INCOMING_INVOICE';
  // Receipts of a known action. The AS4 receipt says which hop delivered it (C3 = the buyer's
  // access point, C5 = the FTA); the action decides when the receipt does not say.
  if (/^(SEND|MAP_AND_SEND_TDD)$/i.test(action)) {
    if (info.receiptFrom === 'C5') return 'TDD_RECEIPT';
    if (info.receiptFrom === 'C3') return 'DELIVERY_RECEIPT';
    return /^SEND$/i.test(action) ? 'DELIVERY_RECEIPT' : 'TDD_RECEIPT';
  }
  return 'UNKNOWN';
}

// Entities in text read from XML (&amp; first, so &amp;lt; stays &lt; in the text).
function unescapeXml(s) {
  return String(s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
}
// One line of text: entities decoded, whitespace collapsed.
const cleanText = (v) => (v == null ? '' : unescapeXml(String(v)).replace(/\s+/g, ' ').trim());
// The rule code of a message: the leading [ibr-tdd-58] token, or null.
const bracketCode = (text) => (/^\[([^\]]+)\]/.exec(text || '') || [])[1] || null;
// Removes every block of one element (by local name), including its children.
const stripBlocks = (name, src) => String(src || '').replace(new RegExp(`<(?:[\\w.-]+:)?${name}(?:\\s[^>]*)?>[\\s\\S]*?</(?:[\\w.-]+:)?${name}>`, 'g'), '');

// One LineResponse: its text (the rule message), the rule code, the reason code (BV, BW, FD, SV ...)
// and the XPath of the element it is about. The reason code is never used as the text.
function lineRule(block) {
  const response = localBlocks('Response', block)[0] || '';
  const reasonCode = localText('StatusReasonCode', block) || null;
  const text = cleanText(localText('Description', response)
    || localText('StatusReason', block)
    || localText('Description', block)
    || '');
  return {
    code: bracketCode(text) || reasonCode,
    reasonCode,
    path: cleanText(localText('LineID', block)) || null,
    text,
  };
}

// A Message Level Response (UBL ApplicationResponse), read by local names, so a default
// namespace and prefixed elements both work. Returns:
//   sender        SenderParty/EndpointID (e.g. 000773 for the FTA, 000237-MLS.EU10 for the buyer AP)
//   responseCode  DocumentResponse/Response/ResponseCode (AP, AB or RE)
//   summary       the document-level Description ("Validation failed with 2 issue(s)" ...)
//   reference     DocumentReference/ID
//   rules         one per LineResponse: { code, reasonCode, path, text }. Fallback when no
//                 LineResponse carries text: every Description except the summary.
//   reasons       the texts of the rules (for the buyer MLS: the summary is added first)
function parseMls(xml) {
  const src = String(xml || '');
  const sender = cleanText(localText('EndpointID', localBlocks('SenderParty', src)[0] || '')) || '';
  const docResp = localBlocks('DocumentResponse', src)[0] || '';
  const header = stripBlocks('LineResponse', docResp);
  const response = localBlocks('Response', header)[0] || '';
  const responseCode = cleanText(localText('ResponseCode', response) || localText('ResponseCode', header)) || '';
  const summary = cleanText(localText('Description', response)) || null;
  const reference = cleanText(localText('ID', localBlocks('DocumentReference', header)[0] || '')) || null;

  let rules = localBlocks('LineResponse', docResp).map(lineRule).filter((r) => r.text);
  const descriptions = localBlocks('Description', src).map(cleanText).filter(Boolean);
  if (!rules.length) {
    // Fallback: no per-line text, so the document-level descriptions (except the summary) are the rules.
    rules = descriptions.filter((d) => d !== summary).map((text) => ({ code: bracketCode(text), reasonCode: null, path: null, text }));
  }
  return { sender, senderEndpoint: sender, responseCode, summary, reference, rules, reasons: rules.map((r) => r.text), descriptions };
}

// Messages for the history and the validation list, from a parsed MLS.
//   FTA (RE): one error per rule; without rules, one error with the summary.
//   Accepted (AP / AB): info messages, one per rule (usually none).
// prefix: "FTA: " for the tax authority, "Buyer AP: " for the buyer's access point.
function mlsMessages(parsed, { prefix = 'FTA: ' } = {}) {
  const severity = parsed.responseCode === 'RE' ? 'error' : 'info';
  if (!parsed.rules.length) {
    if (severity === 'error') return [{ severity, code: 'FTA_RE', reasonCode: null, path: null, message: `${prefix}${parsed.summary || 'Rejected'}` }];
    return [];
  }
  return parsed.rules.map((r) => ({ severity, code: r.code || 'MLS', reasonCode: r.reasonCode, path: r.path, message: `${prefix}${r.text}` }));
}

// Human-readable kind label for the attachments list.
const kindLabel = (kind) => PUSH_KIND[kind] || PUSH_KIND.UNKNOWN;

// Labels of pushes SAP sent for the BUYER's participant (side = BUYER): they belong to an
// incoming document, never to our outgoing one.
const BUYER_PUSH_KIND = {
  TDD_RECEIPT: 'Buyer TDD receipt (C5)',
  FTA_MLS: 'FTA response to buyer TDD',
  DELIVERY_RECEIPT: 'Buyer delivery receipt (C3)',
  BUYER_MLS: 'Buyer MLS',
  ERROR: 'Buyer-side error document',
};
const buyerKindLabel = (kind) => BUYER_PUSH_KIND[kind] || `${kindLabel(kind)} (buyer)`;

// The identifiers a UBL party can be addressed by, lower-cased: "scheme:EndpointID", the bare
// EndpointID and the CompanyID values. partyName: AccountingSupplierParty / AccountingCustomerParty.
function partyParticipants(xml, partyName) {
  const block = localBlocks(partyName, xml)[0] || '';
  const out = new Set();
  const endpoint = /<(?:[\w.-]+:)?EndpointID(?:\s[^>]*?schemeID="([^"]*)")?[^>]*>([^<]*)</.exec(block);
  if (endpoint && endpoint[2].trim()) {
    if (endpoint[1]) out.add(`${endpoint[1].trim()}:${endpoint[2].trim()}`.toLowerCase());
    out.add(endpoint[2].trim().toLowerCase());
  }
  for (const id of localBlocks('CompanyID', block)) if (id.trim()) out.add(id.trim().toLowerCase());
  return [...out];
}

// The fields an incoming invoice is listed by (UBL Invoice / CreditNote). Missing values are null.
function incomingFields(xml) {
  const src = String(xml || '');
  const party = (name) => {
    const block = localBlocks(name, src)[0] || '';
    return {
      taxId: localText('EndpointID', block) || localText('CompanyID', block) || null,
      name: localText('RegistrationName', block) || localText('Name', block) || null,
    };
  };
  const monetary = localBlocks('LegalMonetaryTotal', src)[0] || '';
  const num = (v) => (v === null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
  return {
    docNumber: localText('ID', src),
    issueDate: localText('IssueDate', src),
    currency: localText('DocumentCurrencyCode', src),
    seller: party('AccountingSupplierParty'),
    buyer: party('AccountingCustomerParty'),
    net: num(localText('TaxExclusiveAmount', monetary)),
    gross: num(localText('TaxInclusiveAmount', monetary)),
    tax: num(localText('TaxAmount', localBlocks('TaxTotal', src)[0] || '')),
  };
}

module.exports = {
  escapeHtml, parsePush, drcPushLabel, attachmentFileName, safeFileBase, prettyXml, renderInvoiceHtml, xmlViewPage,
  readPush, classifyPush, parseMls, mlsMessages, unescapeXml, kindLabel, decodePushContent, localText, incomingFields, PUSH_KIND,
  buyerKindLabel, BUYER_PUSH_KIND, partyParticipants,
};
