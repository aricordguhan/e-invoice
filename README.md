# eDocument Compliance Manager

A Node.js web application for e-invoicing compliance across countries and ERP
systems. It takes in invoices, credit notes and debit notes from any source
system and checks them against each country's rules before submission. It then
builds the format the tax authority expects, transmits the documents, and
tracks every document in an eDocument cockpit with a full audit trail.

The functional scope follows the public description of Crimson's *External
Document Compliance Manager for SAP Document and Reporting Compliance* and
SAP's eDocument Cockpit. This is an independent implementation built from
public standards (UBL 2.1, Peppol, national e-invoicing rules), not a copy.

## Setup

Requires Node.js 22.13 or later. It uses the built-in `node:sqlite`, so there are no native dependencies.

```bash
npm install                   # installs every workspace (backend)
cp .env.example .env        # Windows PowerShell: Copy-Item .env.example .env
# edit .env (see below), then:
npm start                   # http://127.0.0.1:3000
npm test                    # tests use their own throwaway settings, never .env
```

### Settings live in `.env`

All settings and secrets are read once at startup by `backend/src/config.js`, from
`.env` in the project folder. Real environment variables override `.env`.
`.env.example` lists every variable with a one-line description.

You must set these before the app will start:

| Variable | When | What |
| --- | --- | --- |
| `JWT_SECRET` | always | Signs the sign-in tokens (JWT, HS256). At least 32 characters. Changing it signs every user out. |
| `API_KEY_PEPPER` | always | Server-side secret used when hashing API keys. At least 32 characters. Changing it invalidates every API key. |
| `ADMIN_INITIAL_PASSWORD` | first start only (empty user table) | Password for the first admin user (`ADMIN_USERNAME`, default `admin`). At least 12 characters. |
| `API_KEY_SAP_S4_PROD`, `API_KEY_ORACLE_EBS`, `API_KEY_DYNAMICS_365` | optional | API keys for those source systems. Leave empty to not create the system. |

If a required value is missing or too short, the app stops and names the
variable. The startup log lists which variables are set, never their values.

### Generating secrets

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

Run it once for each secret (`JWT_SECRET`, `API_KEY_PEPPER`, and each
`API_KEY_*`). Never reuse a value, and never commit `.env` (it is in `.gitignore`).

**Upgrading from 1.x:** add `JWT_SECRET` to `.env` before starting. `SESSION_SECRET` is no longer used and can be removed. Everyone is signed out once, as expected.

The template is `.env.example`: copy it to `.env` and fill in the values.

### API keys

- Keys are stored only as an HMAC-SHA256 hash keyed with `API_KEY_PEPPER`. The plain key is never written to the database or the log.
- **Keys from `.env`** (`API_KEY_*`): their source systems are created or updated on every start and marked *managed by .env* in Administration. They can't be changed in the UI.
  - To rotate one, put a new value in `.env`, restart, and update the source system.
  - If you remove the variable, the key is revoked on the next start.
- **Keys issued in the UI** (Administration → Add source system / Rotate key):
  - The plain key is shown once, so copy it into the source system straight away.
  - *Rotate key* issues a new key and stops the old one immediately. *Revoke* disables the key until a new one is issued.
- **Upgrading from 1.0:** 1.0 stored unpeppered SHA-256 hashes, which can't be converted without the original key. Those keys keep working and are re-hashed with the pepper on their next use. Startup lists them, and the UI marks them *legacy hash*. Rotating them is safer.

### Loading the samples

```bash
npm run samples:make     # regenerate backend/samples/ with current dates (optional)
npm run samples:load     # ingest backend/samples/invoices.json and .csv; then npm start
npm run template:make    # regenerate backend/samples/invoices-template.xlsx (the Excel layout)
```

## Features

**Ingestion**
- Real-time REST API per source system (`POST /api/v1/documents`, `X-API-Key`). It accepts one document, an array, `{"documents": [...]}`, CSV, or UBL 2.1 XML (`Content-Type: application/xml`).
- Batch upload of JSON, CSV, XML or Excel (.xlsx) in the UI, with a per-document result report.
- Excel is checked completely before anything is imported (see *Excel upload*).
- Re-sending a document that hasn't reached the authority replaces it. Re-sending one that has is refused as a duplicate.

**Excel upload (.xlsx)**

Upload an Excel workbook on *Ingest → Batch upload*, or post it to
`POST /api/v1/documents` with `Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`.
Download the layout from `/samples/invoices-template.xlsx`.

- **Same columns as the CSV**, one row per invoice line. Rows with the same document number form one invoice.
- **The whole file is checked first.** Either you get one green line (`File is OK: N invoices, M lines`) and the file is imported through the normal path (validation, cockpit, audit and DRC sending are unchanged), or you get a red list of every problem, with the sheet, row, column, the value found and what to do. The API returns the same list as JSON with HTTP 422, and nothing is imported.
- **Checked:** unknown or missing columns, duplicate column names, empty required cells, text IDs stored as numbers or in scientific notation (TRNs, TINs, document numbers keep their leading zeros), dates (Excel date values and `YYYY-MM-DD` text), plain numbers, duplicate document numbers and invoice header values that differ between lines, UAE seller TRNs of 15 digits (spaces are removed).
- **Formula results** are used; a formula that shows an Excel error is reported.
- **Amounts** are rounded to 2 decimals.
- **Limits:** 25 MB and 10,000 invoice lines per file. Only .xlsx is accepted: macro-enabled (.xlsm) and old (.xls) files are refused.
- Generate the template with `npm run template:make`; it is built from the same column list the checker uses.

**XML (UBL 2.1) ingestion**

Invoices exported as UBL 2.1 XML (Peppol BIS 3.0, PINT AE, ZATCA, or any ERP's
UBL export) can be uploaded on *Ingest → Batch upload* or posted to
`POST /api/v1/documents` with `Content-Type: application/xml`. They are mapped
to the canonical model and validated like JSON or CSV.

- A file holds one `Invoice`, `CreditNote` or `DebitNote`, or a wrapper element of any name with several of them as children.
- **Country** comes from the seller's address (`AccountingSupplierParty/…/Country/IdentificationCode`).
- **Document type:** `CreditNote` → CRN and `DebitNote` → DBN. An `Invoice` with type code 381 or 383 (the ZATCA style) → CRN or DBN.
- **Mapped fields:** ID, IssueDate, currency, CustomizationID/ProfileID, TaxCurrencyCode with the VAT in that currency, BillingReference, both parties (legal name, VAT ID, address), and lines (quantity and unit, price ÷ base quantity, line allowances as discount, VAT category and rate, item code, line VAT). The declared totals come from `LegalMonetaryTotal` and `TaxTotal`.
- **Not mapped:** document-level allowances and charges, prepaid amounts and attachments. `companyCode` is not part of UBL, so it stays empty.
- The XML reader (`backend/src/xml-import.js`) has no dependencies and refuses `DOCTYPE` declarations, so entity-expansion (XXE) attacks are not possible.
- Try it with `backend/samples/invoices.xml`, which has one UAE and one German invoice written by the app's own builders.

**Pre-submission validation**
- Common rules: mandatory fields, dates, document types, line arithmetic, ERP totals compared with recalculated totals, and the tax rate allowed in the country.
- Country packs (`backend/src/countries/`):

| Country | Scheme | Output | Key checks |
| --- | --- | --- | --- |
| India | GST e-Invoice (IRP) schema 1.1 | JSON | GSTIN format, state code and check digit; HSN/SAC; PIN; GST slabs; CGST+SGST vs IGST; 30-day limit; IRN |
| Kenya | KRA eTIMS | JSON | KRA PIN, tax types A/B/C/E, item classification |
| Nigeria | FIRS e-Invoicing (MBS) | JSON | TIN, 7.5% VAT, IRN format |
| Saudi Arabia | ZATCA FATOORA phase 2 | UBL 2.1 XML | VAT number 3…3, buyer VAT, postal code, invoice hash |
| UAE | Peppol PINT AE via an ASP | UBL 2.1 XML | TRN, VAT categories S/Z/E, line and total arithmetic, AED tax currency (see below) |
| DE, BE, NL, FR | PEPPOL BIS Billing 3.0 | UBL 2.1 XML | VAT ID per country, national VAT rates |

**eDocument Cockpit**
- Status tiles, filters (country, source, type, company code, dates, batch), search, paging and CSV export.
- Single and bulk actions:
  - submit, revalidate and check status
  - **apply suggested fixes**
  - cancel at the authority (with a reason, within the country's window)
  - discard
- Document detail tabs: overview, validation messages with suggested fixes, generated payload, authority response, and history.
- *Edit & reprocess*: correct a document in place. It is revalidated immediately, and the changed fields are logged.

**Processing and governance**
- Status flow: `VALIDATION_FAILED → READY → QUEUED → SUBMITTED → ACCEPTED → CANCELLED`, with branches to `REJECTED`, `ERROR` and `DISCARDED`.
- Auto-submit can be switched on or off per source system. A background worker submits documents and polls the authority, retrying connection errors 3 times (`RETRY_BASE_MS`, doubling each time).
- Append-only audit trail, enforced by database triggers.
- Roles: `viewer` (read only), `operator` (process documents) and `admin` (source systems, API keys, users).
- Sign-in with a JWT (HS256, 8 hours) in an HttpOnly, SameSite=Strict cookie, or `Authorization: Bearer` for API clients. Every request re-checks the user in the database, so a deactivated, deleted or reset user is signed out at once. A CSRF header check, peppered API-key hashes, and CSV export protected against formula injection.

**User management (Administration → Users, admin only)**
- List users (username, role, active, created, last sign-in), add a user, change a role, activate or deactivate, reset a password, delete.
- Passwords: at least 12 characters, stored only as scrypt salted hashes. Existing shorter passwords keep working until they are reset.
- An admin cannot delete, demote or deactivate their own account, and the last active admin can never be removed or demoted.
- Every change is written to the audit trail (`USER_CREATED`, `USER_ROLE_CHANGED`, `USER_ACTIVATED`, `USER_DEACTIVATED`, `USER_PASSWORD_RESET`, `USER_DELETED`, `LOGIN_FAILED`).
- Every route checks the admin role on the server; the page is only a convenience.
- Existing databases are upgraded at startup: the `users` table gets `active`, `token_version`, `last_login_at` and `updated_at`, on both SQLite and MySQL.

**Theme**
- Light and dark mode. The sun/moon button in the top bar (and on the sign-in page) switches between them. By default the theme follows the system setting; the choice is remembered in this browser.

## UAE pack (Peppol PINT AE)

The UAE uses the Peppol **5-corner model**: seller → seller's ASP (Accredited
Service Provider) → buyer's ASP → buyer, with both ASPs reporting the tax data
to the FTA. This app is corner 1, so its UAE "authority" connector is your ASP,
not the FTA.

All identifiers, codes and rates are in **`backend/src/countries/ae-config.js`**. That
file is marked *confirm against the current PINT AE specification*: check it with
your ASP before going live. The defaults are:

| Setting | Default |
| --- | --- |
| CustomizationID | `urn:peppol:pint:billing-1@ae-1` |
| ProfileID | `urn:peppol:bis:billing` |
| Peppol scheme for a TRN | `0235` |
| Type codes | 380 invoice, 381 credit note |
| VAT categories | `S` standard 5%, `Z` zero-rated 0%, `E` exempt |

### Rules

All of these are errors, except where marked. Every message states the field,
what was found and what is expected.

1. Invoice (UBL `Invoice`) or credit note (UBL `CreditNote`) only; credit notes reference the original invoice.
2. CustomizationID and ProfileID are present. A different CustomizationID is a warning.
3. Invoice number is present.
4. Issue date is valid and written YYYY-MM-DD.
5. A document type code exists (380 or 381).
6. Currency is a 3-letter ISO code, normally AED. Any other currency needs `taxCurrency: "AED"` and `taxAmountInTaxCurrency` (the VAT total in AED).
7. Seller legal name is present.
8. Seller TRN is exactly 15 digits.
9. Buyer legal name is present.
10. Buyer TRN: a **warning** if missing (the buyer may not be VAT-registered), an error if present but not 15 digits.
11. At least one line. Each line has a quantity, an item name, a net amount and a VAT category.
12. VAT category is S, Z or E, with the matching rate. Line VAT must equal rate × net (tolerance 0.01).
13. The line nets add up to the declared net total (tolerance 0.01).
14. Net + VAT = gross (tolerance 0.01). The declared VAT total must also equal the sum of the line VAT.
15. When totals are sent, the VAT total and payable amount are present, and payable equals gross.

### Input fields

The UAE uses the same document model and endpoints as every other country, plus
these optional fields (other countries ignore them):

- Document level: `customizationId`, `profileId`, `taxCurrency`, `taxAmountInTaxCurrency`, and `declaredTotals.payable`.
- Line level: `vatCategory` and `declaredTaxAmount`.

CSV adds the columns `vatCategory`, `lineTaxAmount`, `customizationId`,
`profileId`, `taxCurrency`, `taxAmountInTaxCurrency`, `declaredNet`,
`declaredTax`, `declaredGross` and `declaredPayable`.

Optional columns (a file may leave them out; CSV and Excel alike), needed for
PINT AE:

- Seller and buyer: `sellerEndpointId` / `buyerEndpointId` (the 10-digit TIN
  used as Peppol endpoint), `sellerLegalId`, `sellerLegalIdType` (TL, EID, PAS,
  CD), `sellerLegalAuthority`, and the same four with `buyer`.
- Header: `issueTime` (HH:MM:SS), `dueDate` (YYYY-MM-DD), `transactionType`,
  `paymentMeansCode` (UNCL 4461, e.g. 30 = credit transfer), `iban`, `bic`.
- Line: `commodityCode`.

### Suggested fixes

Some validation messages carry a suggested fix. An operator applies them with
**Apply suggested fixes**, on one document or in bulk. The document is then
revalidated, and the change is recorded in the audit trail. Only these fields
can be fixed, and the server enforces that list:

- a missing CustomizationID or ProfileID is set to the default;
- a day-first date such as `05.11.2026` or `05/11/2026` becomes `2026-11-05`;
- spaces and dashes are removed from a TRN, but only when exactly 15 digits remain.

Currency codes are upper-cased automatically on input, as for every country.
Amounts, quantities, party data, VAT data and other TRN problems are never
changed automatically.

### Limits

- **Not supported:** debit notes, prepaid amounts, document-level allowances and charges, rounding amounts, and out-of-scope VAT categories (for example `O`).
- **No cancellation:** a correction is made by issuing a credit note.
- **No full PINT AE validation:** these checks are a pre-submission subset. The ASP runs the full PINT AE schematron, and its result appears as an acceptance or a rejection.

## Tax-authority connectors

`AUTHORITY_MODE=simulator` (the default) simulates every authority. A document
number containing `REJ` is rejected (the UAE simulator gives an ASP routing
reason). One containing `ERR` gets a connection error and is retried 3 times
before ending in *Transmission error*.

`AUTHORITY_MODE=live` uses real connectors only. A country without one fails
with a clear, non-retryable error instead of being silently simulated. The
connector settings in `.env` are `UAE_ASP_*`, `INDIA_GSP_*`, `KENYA_ETIMS_*`,
`NIGERIA_FIRS_*`, `SAUDI_ZATCA_*` and `PEPPOL_AP_*`, each with `_BASE_URL`,
`_CLIENT_ID` and `_CLIENT_SECRET`.

### Connecting to a real UAE ASP

`backend/src/authority/uae-asp.js` has a `TODO(live ASP)` in its live connector. To finish it you need:

1. A contract with an FTA-accredited ASP, and Peppol participant registration for your TRN (scheme `0235`).
2. The ASP's API base URL, plus client credentials (`UAE_ASP_BASE_URL`, `UAE_ASP_CLIENT_ID`, `UAE_ASP_CLIENT_SECRET`).
3. The ASP's API details. Typically you:
   - get an OAuth2 token;
   - send the UBL XML with the sender and receiver participant IDs;
   - poll the message status (delivered and reported to the FTA, or rejected with a reason).
4. Confirmation of the values in `ae-config.js` against the PINT AE version your ASP certifies.

Mark network and 5xx errors `retryable = true`, so the worker's retry logic applies.

### Sending to SAP Document and Reporting Compliance instead

If your company already runs SAP DRC (cloud edition) on BTP, the app can hand
validated documents to DRC, and DRC does the country submission. The connector
is `backend/src/authority/drc.js`.

1. From the BTP service key, set `DRC_BASE_URL`, `DRC_TOKEN_URL`, `DRC_CLIENT_ID`
   and `DRC_CLIENT_SECRET` (OAuth2 client credentials).
2. From the DRC API on the SAP Business Accelerator Hub, set `DRC_SUBMIT_PATH`
   and `DRC_STATUS_PATH` (`{id}` stands for the ID DRC returns), and
   `DRC_SEND_AS` (`payload` = the generated PINT AE XML, `document` = the app's
   invoice JSON).
3. Test by hand before going live:
   `npm run drc -- login`, `npm run drc -- export AE-INV-1001`,
   `npm run drc -- send AE-INV-1001`, `npm run drc -- status <DRC id>`.
4. Set `DRC_COUNTRIES=AE` and `AUTHORITY_MODE=live`. UAE documents now go to
   DRC; the cockpit shows DRC's status and keeps its full reply.

DRC's status words are mapped to Accepted / Rejected / pending in
`classify()` in `drc.js`; adjust the word lists once you have seen real replies.

In SOAP mode (`DRC_PROTOCOL=soap`) the app does not poll: DRC's result arrives as
a push to `/api/v1/drc/push`. A Schematron rejection from DRC is shown per rule, and the
document is set to Rejected (not retried). While a document waits for the FTA,
the cockpit shows the latest SAP milestone (for example "Delivered to buyer access point").

**Outbound envelope.** `DRC_ENVELOPE` decides whether the generated UBL document is
wrapped in a Standard Business Document Header (SBDH):

- `auto` (default): an SBDH in SOAP mode, as before; the REST API gets the raw document.
- `sbdh`: always wrap the document (also for a REST submit).
- `none`: never add an SBDH (SOAP mode still gets its SOAP envelope).

The SBDH sender and receiver are normally read from the document's seller and buyer
`cbc:EndpointID`. Set `PEPPOL_SENDER_ID` and `PEPPOL_RECEIVER_ID` to use fixed Peppol
participant IDs instead. The format is a four-digit ISO 6523 scheme, a colon and the
value, for example `0235:1000619393`; an invalid value stops the app at start-up with a
`ConfigError`. When a configured ID and the document's EndpointID are both present and
differ, the document is not sent: it is parked as `VALIDATION_FAILED` with a message
naming the setting to fix. Such a document is never retried automatically.

SAP can authenticate a push in either of two ways, and a push is accepted if either
one matches:

- **Basic auth**, on `/api/v1/drc/push`, with `DRC_PUSH_USER` and `DRC_PUSH_PASSWORD`.
- **Token in the URL**, on `/api/v1/drc/push/<token>`, for pushes that send no
  `Authorization` header. `DRC_PUSH_TOKEN` is the token (at least 32 characters,
  see "Generating secrets"). If `DRC_PUSH_SYSTEM_ID` is set (comma-separated,
  e.g. `EDOCAPP`), the request's `systemid` header must also be one of those values.
  A wrong token or systemid gets HTTP 401, and nothing is stored.

Every accepted push is stored in full in `drc_pushes` (received time, `systemid`,
`partnerid`, content type, length, body, plus the decoded content, its kind, the
correlation key and a dedupe key). Each push writes one summary line to the log:
`[drc push] time=… systemid=… action=… documentType=… documentId=… kind=… result=… reply=… duplicate=yes|no`.
The token never appears in the log: the path is logged as `/api/v1/drc/push/<redacted>`.

A push is matched to one of our documents in this order, and the key used is stored
on the push (`match_key`):

1. `INVOICE_UUID`: the `cbc:UUID` of the invoice the message is about.
2. `INSTANCE_ID`: the SBDH InstanceIdentifier (SAP also puts it in `DocumentName`).
3. `AUTHORITY_REF`: the SAP document/message ID returned when the invoice was submitted.
4. `DOC_NUMBER_TIN`: the invoice number plus the sender's (supplier's) TIN, for when
   invoice numbers repeat across suppliers.
5. `DOC_NUMBER`: the invoice number alone, for messages that carry no TIN.

A push that matches none of these is still stored and answered, and is listed on the
dashboard under "Unmatched SAP DRC pushes". Incoming invoices (`CREATE` / `Invoice`)
are stored as incoming documents (`incoming_documents`, status RECEIVED); they are
never submitted by this app.

Re-sent copies of a push are deduplicated by the SAP message ID when the envelope has
one, else by a SHA-256 of the raw body. The dedupe key has a UNIQUE index, so two
concurrent copies cannot both become the original. A copy is stored with `duplicate_of`
set and changes nothing: no history events, no attachments, no status changes. A
duplicate is answered `200`; a non-SOAP caller also gets `{"duplicate":true}` and the
`X-DRC-Duplicate: true` header. A SOAP envelope keeps `DRC_PUSH_REPLY`'s answer, so SAP
never sees an unexpected reply shape.

`DRC_PUSH_MAX_BODY` sets the largest accepted push body, using express size syntax
(`512kb`, `5mb`, `1048576`); the default is `5mb`. A larger body is rejected with
HTTP 400 and is not stored.

Delivery of DRC's answer is tracked separately from the authority's verdict. A document
has `response_status`:

- `NONE`: no response expected yet.
- `PENDING`: submitted, waiting for the push (or for a poll).
- `RECEIVED`: a matching push (or poll) delivered the response.
- `FAILED`: the response arrived but could not be applied, or a retry failed.

The cockpit shows two badges, for example `Authority: ACCEPTED` and
`Response: FAILED (retry)`. An admin can use **Retry response**; it only re-fetches or
polls the response, and never submits the invoice again. Each attempt is recorded in
`drc_response_attempts`. From the command line,
`npm run drc-replay -- --response-only [docNumber]` does the same for submitted
documents. For a SOAP connector with no status endpoint the retry explains that the
response can only arrive by push, and still does not resubmit.

`DRC_PUSH_REPLY` sets the answer to SAP's push. `response` (default) is HTTP 200,
`text/xml; charset=UTF-8`, and the `DcpPushServiceResponse` inside a SOAP envelope.
The other modes are `soap` (the reply the app sent before), `soap-full` (the full
SOAP 1.1 envelope with the `soap-env` prefix), `envelope` (an empty `<soap:Body/>`)
and `empty` (HTTP 200, no body). If SAP still shows "Failed to push" for CREATE
pushes, try the other modes in that order.

The `response` reply follows SAP's own contract, the `DCPPUSHSERVICE` WSDL of an SAP ECC system
(`backend/test/fixtures/dcppushservice.wsdl`, host name removed): a SOAP 1.1 envelope with
`DcpPushServiceResponse` holding, unqualified and in this order, `ExternalResponse`, `Message`
(`Code`, `Description`) and `Status`. All three are required by the WSDL, so the empty
`DcpPushServiceResponse` of the `soap` and `soap-full` modes does **not** match it: keep
`DRC_PUSH_REPLY=response`. `backend/test/push-contract.test.js` checks the reply against the WSDL,
and `backend/test/c5-reply.test.js` pins the exact reply to a C5 receipt.

`DRC_PUSH_DEBUG=1` also logs every request header (secrets redacted) and the first
2000 characters of each body. Bodies are business data (SAP's `Content` is base64),
so keep the log private. Leave it off in normal operation.

Once the FTA has given its verdict on a document (a Message Level Response from
`000773`, accepted or rejected), the document is final in this app: revalidate,
edit, resubmit and cancel are refused with HTTP 409, and the buttons are disabled
with the reason. A "create correction" flow does not exist yet. The same document
number is not submitted again once another document has an FTA verdict.

`DRC_UUID_MODE` (testing only, SOAP mode) sets the UUID the SBDH and the UBL document
carry: `hash` (default: the app's own UUID in `cbc:UUID`), `instance` (the SBDH
InstanceIdentifier is also the `cbc:UUID`) or `omit` (no `cbc:UUID`, as SAP S/4
sends it). The value used is stored with the document. It is for finding out why
buyer-side S/4 systems do not get the TDD result.

The rejection messages of the FTA and the buyer access point are read from the MLS
LineResponse texts (the rule codes such as `ibr-tdd-58` are the leading `[...]` token). After a parser
fix, `npm run reparse-pushes -- --doc <docNumber>` (or `--all`) re-reads the stored MLS pushes and
updates the messages of the existing history entries in place. It adds no events and changes no
status. It briefly lifts the append-only guard on `audit_log` to do that, and restores it.

At start-up the app warns if `DATABASE_PATH` is inside the app folder (Hostinger
overwrites that folder on each deployment) or if neither the Basic-auth pair nor
`DRC_PUSH_TOKEN` is set.

## Folder structure

```
edoc-compliance-manager/
├── package.json             npm workspaces; the commands below run from here
├── .env                     your settings (not in git; stays here)
├── data/                    SQLite database (created on first start; not in git)
├── README.md
├── backend/                 Node.js server, API, database, tests
│   ├── package.json
│   ├── src/
│   │   ├── config.js        the only reader of .env / environment variables
│   │   ├── server.js        start-up, startup checks, worker
│   │   ├── app.js           HTTP API, auth, roles, API keys; serves frontend/
│   │   ├── users.js         user administration (admin only): roles, activation, passwords
│   │   ├── excel.js         Excel (.xlsx) checker: every problem found before import
│   │   ├── db.js            schema, migrations, bootstrap from config, key hashing
│   │   ├── service.js       ingestion, lifecycle, suggested fixes, worker, queries, audit
│   │   ├── model.js         canonical document model, CSV mapping
│   │   ├── xml-import.js    XML reader, UBL 2.1 → canonical mapping
│   │   ├── validation.js    common rules
│   │   ├── countries/       country packs (rules + payload builders)
│   │   └── authority/       connectors: sandbox, UAE ASP, DRC
│   ├── samples/             demo batches
│   ├── scripts/             generator, loader and DRC helper scripts
│   ├── exports/             DRC/Peppol WSDL files and exported payloads (not in git)
│   └── test/                node:test suites (helpers.js holds the test-only settings)
└── frontend/                web UI, plain HTML/CSS/JS (no build step)
    ├── index.html
    └── src/                 app.js, styles.css
```

Run everything from the project root:

```bash
npm run dev                  # development: restarts on change; serves the UI and API on one port
npm start                    # production: one Node process, one port
npm test                     # all test suites
```

## Using MySQL instead of SQLite

SQLite (one file, `DATABASE_PATH`) is the default. To use MySQL / MariaDB,
for example Hostinger MySQL, set in `.env`:

```
DB_CLIENT=mysql
DB_HOST=<host>
DB_PORT=3306
DB_NAME=<database>
DB_USER=<user>
DB_PASSWORD=<password>
DB_SSL=0
```

Run `npm install` (adds `mysql2`), then `npm run db:check`: it connects and
creates the tables. When running on your own PC against a hosted database,
allow your PC's IP under the host's remote / external connections first.
If the host does not allow triggers, the start-up log says so; the app itself
never changes or deletes audit rows.
