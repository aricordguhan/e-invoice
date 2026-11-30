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

module.exports = {
  escapeHtml, parsePush, drcPushLabel, attachmentFileName, safeFileBase, prettyXml, renderInvoiceHtml, xmlViewPage,
};
