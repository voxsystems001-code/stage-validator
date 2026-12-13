import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';

import {
  FIELD_DRAWER_MAP,
  FIELD_NAMES,
  buildEntryGate,
  validate54DataSheet,
} from './entry-gate.mjs';

const RULES = '# Deployment-specific rules\n\nRead-only baseline for this deployment.\n';
const RULES_SHA256 = crypto.createHash('sha256').update(RULES, 'utf8').digest('hex');
const HEADER = FIELD_NAMES.join(',');
const BASE = {
  deploymentId: 'deployment-test-001',
  deploymentRulesText: RULES,
  expectedRulesSha256: RULES_SHA256,
};

function csvCell(value) {
  const text = String(value);
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

test('missing 54_DATA_SHEET blocks entry with exact response and no handoff', () => {
  const result = buildEntryGate(BASE);
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.code, 'MISSING_54_DATA_SHEET');
  assert.equal(result.response, 'EXPECTING 54 DATA SHEET');
  assert.equal(result.entry_cleared, false);
  assert.equal(result.work_may_start, false);
  assert.equal(result.handoff, null);
});

test('a header-only 54-column sheet is a valid zero-event baseline', () => {
  const result = buildEntryGate({ ...BASE, dataSheetText: HEADER + '\r\n' });
  assert.equal(result.status, 'READY_FOR_WORK');
  assert.equal(result.work_may_start, true);
  assert.equal(result.handoff['54_DATA_SHEET'].field_count, 54);
  assert.equal(result.handoff['54_DATA_SHEET'].record_count, 0);
  assert.deepEqual(result.handoff['54_DATA_SHEET'].records, []);
  assert.equal(result.handoff['54_DATA_SHEET'].empty_sheet_is_valid, true);
});

test('250 prepared formula-only PENDING rows are not counted as events', () => {
  const pending = Array(54).fill('');
  pending[FIELD_NAMES.indexOf('order_sensitivity_check')] = 'PENDING';
  pending[FIELD_NAMES.indexOf('verification_status')] = 'PENDING';
  const csv = [HEADER, ...Array(250).fill(pending.join(','))].join('\r\n') + '\r\n';
  const validated = validate54DataSheet(csv);
  assert.equal(validated.ok, true);
  assert.equal(validated.record_count, 0);
  assert.equal(validated.prepared_blank_rows_ignored, 250);
});

test('a populated row is passed through unchanged in the handoff', () => {
  const row = Array(54).fill('');
  row[FIELD_NAMES.indexOf('record_id')] = 'rec-001';
  row[FIELD_NAMES.indexOf('run_id')] = 'run-001';
  row[FIELD_NAMES.indexOf('event_seq')] = '1';
  row[FIELD_NAMES.indexOf('artifact_name')] = 'sample.txt';
  row[FIELD_NAMES.indexOf('token_text')] = 'piece, with "quotes"';
  const csv = HEADER + '\r\n' + row.map(csvCell).join(',') + '\r\n';

  const result = buildEntryGate({ ...BASE, dataSheetText: csv, dataSheetName: 'Token Log.csv' });
  assert.equal(result.status, 'READY_FOR_WORK');
  assert.equal(result.handoff['54_DATA_SHEET'].filename, 'Token Log.csv');
  assert.equal(result.handoff['54_DATA_SHEET'].record_count, 1);
  assert.equal(result.handoff['54_DATA_SHEET'].records[0][FIELD_NAMES.indexOf('token_text')], 'piece, with "quotes"');
  assert.equal(result.handoff.field_drawer_map.length, 54);
  assert.equal(result.handoff.field_drawer_map[53].drawer_id, 'D054');
});

test('wrong or reordered columns block entry', () => {
  const headers = [...FIELD_NAMES];
  [headers[0], headers[1]] = [headers[1], headers[0]];
  const result = buildEntryGate({ ...BASE, dataSheetText: headers.join(',') + '\n' });
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.code, 'INVALID_54_DATA_SHEET');
  assert.equal(result.handoff, null);
});

test('deployment-specific rules are required; no global fallback is used', () => {
  const result = buildEntryGate({
    deploymentId: BASE.deploymentId,
    dataSheetText: HEADER + '\n',
  });
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.code, 'MISSING_DEPLOYMENT_RULES');
  assert.equal(result.handoff, null);
});

test('a mismatched per-deployment rule pin blocks entry', () => {
  const result = buildEntryGate({
    ...BASE,
    expectedRulesSha256: '0'.repeat(64),
    dataSheetText: HEADER + '\n',
  });
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.code, 'DEPLOYMENT_RULES_HASH_MISMATCH');
  assert.equal(result.handoff, null);
});

test('the supplied deployment rulebook is delivered verbatim after its pin matches', () => {
  const deploymentRulesText = '# Different deployment rules\n';
  const expectedRulesSha256 = crypto.createHash('sha256').update(deploymentRulesText, 'utf8').digest('hex');
  const result = buildEntryGate({
    deploymentId: 'deployment-002',
    deploymentRulesText,
    expectedRulesSha256,
    dataSheetText: HEADER + '\n',
  });
  assert.equal(result.status, 'READY_FOR_WORK');
  assert.equal(result.handoff.deployment_id, 'deployment-002');
  assert.equal(result.handoff.deployment_rules.text, deploymentRulesText);
  assert.equal(result.handoff.boundary.rules_trust_scope, 'this deployment only');
  assert.equal(result.handoff.boundary.repository_write_permission_granted, false);
});

test('the 54-field map is a one-to-one D001-D054 mapping', () => {
  assert.equal(FIELD_NAMES.length, 54);
  assert.equal(FIELD_DRAWER_MAP.length, 54);
  for (let index = 0; index < 54; index += 1) {
    assert.equal(FIELD_DRAWER_MAP[index].field_number, index + 1);
    assert.equal(FIELD_DRAWER_MAP[index].field_name, FIELD_NAMES[index]);
    assert.equal(FIELD_DRAWER_MAP[index].drawer_id, 'D' + String(index + 1).padStart(3, '0'));
  }
  const result = buildEntryGate({ ...BASE, dataSheetText: HEADER + '\n' });
  assert.equal(Object.keys(result.handoff.field_schema.properties).length, 54);
  assert.equal(result.handoff.field_schema.required.length, 54);
  assert.equal(result.handoff.field_schema.properties.notes['x-drawer-id'], 'D054');
});
