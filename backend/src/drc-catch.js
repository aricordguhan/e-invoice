// Diagnostic catch-all for SAP DRC traffic. Active only with DRC_CATCH_ALL=1.
//
// It sees every request that no earlier route answered: it logs the request
// (headers with secrets redacted, the first 3000 characters of the body),
// stores the full body in table drc_catch, and replies. It never logs or stores
// credentials, cookies or tokens. Static files still go to the static handler.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const REDACTED = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-csrf-token', 'x-api-key']);
const LOG_BODY_CHARS = 3000;
const MAX_BODY = '25mb';

// Header values for logs and storage: secrets become "<redacted>", the name stays.
function redactHeaders(headers) {
  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, REDACTED.has(k.toLowerCase()) ? '<redacted>' : v]));
}

// The URL as logged and stored: query values whose names suggest a secret are redacted.
const SECRET_QUERY = /(token|key|secret|pass|pwd|auth|sig)/i;
function safeUrl(url) {
  return String(url).replace(/([?&])([^=&]+)=([^&]*)/g, (m, sep, name, value) => (SECRET_QUERY.test(name) ? `${sep}${name}=<redacted>` : m));
}

// One log value on one line, short enough to read.
const oneLine = (v) => String(v ?? '-').replace(/[\r\n\t]+/g, ' ').slice(0, 300);

// 'none' (no Basic header), 'ok', or 'mismatch'. Compared in constant time.
function basicAuthResult(header, user, password) {
  const m = /^Basic (.+)$/i.exec(header || '');
  if (!m) return 'none';
  if (!user || !password) return 'mismatch';
  const given = Buffer.from(Buffer.from(m[1], 'base64').toString('utf8'));
  const want = Buffer.from(`${user}:${password}`);
  return given.length === want.length && crypto.timingSafeEqual(given, want) ? 'ok' : 'mismatch';
}

// True for requests that the static handler serves (the UI and the samples).
function isStaticFile(urlPath, frontendDir, samplesDir) {
  let p;
  try { p = decodeURIComponent(String(urlPath).split('?')[0]); } catch { return false; }
  if (p === '/') return true;
  const candidate = p.startsWith('/samples/') ? path.join(samplesDir, p.slice('/samples/'.length)) : path.join(frontendDir, p);
  const file = path.resolve(candidate);
  const inside = [frontendDir, samplesDir].some((root) => file.startsWith(path.resolve(root) + path.sep));
  return inside && fs.existsSync(file) && fs.statSync(file).isFile();
}

// The body as text. Bodies that an earlier parser already read (JSON, text/xml)
// come back as parsed; the raw bytes are kept for every other type.
function bodyText(body) {
  if (Buffer.isBuffer(body)) return body.toString('utf8');
  if (typeof body === 'string') return body;
  if (body && typeof body === 'object' && Object.keys(body).length) return JSON.stringify(body);
  return '';
}

function createDrcCatch({ db, pushUser, pushPassword, frontendDir, samplesDir, log = (...m) => console.log(...m), logError = (...m) => console.error(...m), now = () => new Date() }) {
  const readRaw = express.raw({ type: () => true, limit: MAX_BODY });

  async function handle(req, res) {
    const body = bodyText(req.body);
    const headers = redactHeaders(req.headers);
    const at = now().toISOString();
    const ct = req.get('content-type');
    const len = req.get('content-length') || String(Buffer.byteLength(body));

    const url = safeUrl(req.originalUrl);
    log(`[drc catch] ${at} ${req.method} ${oneLine(url)} ct=${oneLine(ct)} len=${len} ua=${oneLine(req.get('user-agent'))}`);
    for (const [name, value] of Object.entries(headers)) {
      log(`[drc catch]   ${name}: ${oneLine(Array.isArray(value) ? value.join(', ') : value)}`);
    }
    log(`[drc catch] body (${body.length} chars, first ${LOG_BODY_CHARS}): ${body.slice(0, LOG_BODY_CHARS)}`);

    try {
      await db.prepare('INSERT INTO drc_catch (at, method, path, headers_json, body) VALUES (?,?,?,?,?)')
        .run(at, req.method, url, JSON.stringify(headers), body);
    } catch (e) {
      logError('[drc catch] could not store the request:', e.message);
    }

    // Fetch of a CSRF token (SAP's pattern: GET/HEAD with "X-CSRF-Token: Fetch").
    if (['GET', 'HEAD'].includes(req.method) && String(req.get('x-csrf-token') || '').toLowerCase() === 'fetch') {
      return res.set('x-csrf-token', 'dummy').status(200).end();
    }
    const auth = basicAuthResult(req.get('authorization'), pushUser, pushPassword);
    log(`[drc catch] basic auth: ${auth}`);
    if (auth === 'mismatch') {
      return res.set('WWW-Authenticate', 'Basic realm="drc-push"').status(401).end();
    }
    return res.status(200).end();
  }

  return function drcCatch(req, res, next) {
    if (['GET', 'HEAD'].includes(req.method) && isStaticFile(req.path, frontendDir, samplesDir)) return next();
    readRaw(req, res, (err) => {
      if (err) return res.status(err.status || 400).end();
      handle(req, res).catch((e) => {
        logError('[drc catch] failed:', e.message);
        if (!res.headersSent) res.status(500).end();
      });
    });
  };
}

module.exports = { createDrcCatch, redactHeaders, basicAuthResult, isStaticFile, bodyText, safeUrl, REDACTED };
