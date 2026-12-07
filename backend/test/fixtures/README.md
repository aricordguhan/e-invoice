# SAP DRC push fixtures

## real-push-<id>-<kind>.xml (production)

Full DcpPushService bodies exported from the `drc_pushes` table of the production
database (ids in the file name). They are the reference for the parsers:

- `real-push-36-delivery_receipt.xml`   SEND / Response: receipt from the buyer's access point, document FDC-EXT-TEST-0016
- `real-push-37-tdd_receipt.xml`        MAP_AND_SEND_TDD / Response: receipt from the FTA (C5)
- `real-push-38-fta_mls.xml`            CREATE / MessageLevelResponse from the FTA (000773): RE with two rule messages
- `real-push-39-buyer_mls.xml`          CREATE / MessageLevelResponse from the buyer's access point: AP
- `real-push-34-buyer_mls.xml`, `real-push-35-fta_mls.xml`   the same kinds for FDC-EXT-TEST-0015

Invoice numbers, party data and tax IDs are real: do not copy these files into
public places or into bug reports.

## synthetic-*.xml (hand-written, not production)

- `synthetic-fta-mls-ap.xml`        an FTA acceptance (AP): no production row with this verdict was available
- `synthetic-incoming-invoice.xml`  an incoming UBL invoice (CREATE / Invoice): no production row was available
- `synthetic-c5-tdd-receipt.xml`    a sanitized C5 receipt (MAP_AND_SEND_TDD / Response, AS4 eb:Receipt from C5):
  invented IDs, no certificate or signature. Used by `c5-reply.test.js`, which pins the exact reply SAP gets
- `synthetic-c5-tdd-receipt-buyer.xml`  the same receipt pushed for the BUYER's participant (AltPartnerId and
  OrganizationId `0235:1009876543`, the test buyer), with our invoice number as DocumentId
- `synthetic-fta-mls-re-buyer.xml`  an FTA MLS (RE) on the buyer's TDD, AltPartnerId = the test buyer.
  Both are used by `buyer-side-push.test.js`: they must never attach to our outgoing document

## dcppushservice.wsdl (SAP contract)

The DCPPUSHSERVICE WSDL exported from an SAP ECC system (SOAMANAGER). The endpoint host and the
BusinessApplicationID were replaced. Used by `push-contract.test.js`.
