# SAP DRC push fixtures

These files are SYNTHETIC. They follow the format of the pushes SAP DRC sends
(DcpPushService, base64 Content wrapped over several lines), with made-up
identifiers and the `SYNTHETIC-PARTNER` AltPartnerId. They were written by hand
because the production drc_pushes rows were not available to the author.

To replace them with real bodies: export `drc_pushes.body` rows (for example
`SELECT body FROM drc_pushes WHERE id IN (...)`) into `drc-push-*.xml` with the
same names, and check that the tests still pass. Do not commit real customer data:
remove invoice numbers, party names and tax IDs first.
