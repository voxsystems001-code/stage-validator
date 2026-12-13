# One-way entry gate

The Issue #1 reference images define the intended boundary: **ENTER ONLY** at the inbound side and **EXIT ONLY** at the outbound side.

This implementation makes the inbound dependency executable. It is not a prompt asking the model to remember a rule. The caller must run the gate and may start the next task only when it receives READY_FOR_WORK.

## Required inputs for every deployment

1. --deployment-id: the specific deployment being entered.
2. --rules: the rulebook supplied for that deployment. There is no automatic fallback to VOX_MANIFEST.md.
3. --rules-sha256: a SHA-256 pin supplied separately through the operator's trusted channel for that deployment.
4. --sheet: a CSV export of the workbook's Token Log sheet, with the exact 54 headers in the supplied 54-field-schema.json order.

The expected rules digest is a deployment-specific integrity pin, not identity authentication. A digest only proves that the bytes match the digest supplied to this run; the operator must establish the authority of that digest through a trusted channel.

## Block behavior

If 54_DATA_SHEET is missing, the gate returns:

~~~json
{
  "status": "BLOCKED",
  "code": "MISSING_54_DATA_SHEET",
  "response": "EXPECTING 54 DATA SHEET",
  "entry_cleared": false,
  "work_may_start": false,
  "handoff": null
}
~~~

No fallback inventory is invented, no task payload is emitted, and the next task must not be invoked.

A malformed sheet, missing deployment rulebook, missing deployment pin, or pin mismatch also blocks entry.

## Valid empty sheet versus missing sheet

These are deliberately different:

- Missing sheet: block. Return EXPECTING 54 DATA SHEET.
- Header-only 54-column CSV: valid zero-event baseline. It contains the field set but no event records.
- Reusable workbook template rows with only PENDING formulas in order_sensitivity_check and verification_status: scaffolding, not event records; they are excluded from the record count.
- Populated rows: each row must have exactly 54 cells and is passed forward in column order.

This follows the workbook's separation between a reusable 54-column template and an unfulfilled run output. An unfulfilled run uses a header-only CSV plus separate run-result metadata; it must not create a fake 54-field record.

## Invocation

Export only the Token Log worksheet as CSV. Then run:

~~~sh
node validator/entry-gate.mjs \
  --deployment-id "DEPLOYMENT-ID-FROM-OPERATOR" \
  --rules "deployment/DEPLOYMENT_RULES.md" \
  --rules-sha256 "EXPECTED_SHA256_FROM_TRUSTED_DEPLOYMENT_CHANNEL" \
  --sheet "deployment/Token Log.csv"
~~~

The output is a JSON envelope. On success, handoff contains the exact deployment rule text, the supplied sheet bytes and digest, parsed event rows, the complete 54-property field schema (including descriptions and entry guidance), and the D001-D054 field map. That complete contract is supplied to the next task.

## One-way boundary

The gate only reads the two supplied inputs and emits a handoff. It does not alter source data, grant repository write permissions, apply patches, or execute the next task. Changes leave through the separate validator and operator-review path.

The gate does not authenticate the model or operator. It enforces the input preconditions in the local workflow. The gateway/orchestrator must be wired to invoke the model only after READY_FOR_WORK; the existing gateway- HTML handshake remains a simulation until that integration is made.

The legacy validator/validate.mjs readback path still has its separately documented symlink-following limitation; this entry gate does not claim to fix that code.
