#!/usr/bin/env node
/**
 * One-way repository entry gate.
 *
 * The next task receives a handoff only after:
 *   1. A 54-column Token Log CSV is supplied and its header is exact.
 *   2. Deployment-specific rules are supplied for this deployment.
 *   3. The rule bytes match a separately supplied, deployment-specific SHA-256 pin.
 *
 * This module never loads VOX_MANIFEST.md (or any other default rulebook).
 * It does not execute the next task or write to the repository.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SCHEMA_PATH = new URL('./schemas/54-field-schema.json', import.meta.url);
const MAP_PATH = new URL('./schemas/field-drawer-map.json', import.meta.url);
const FIELD_SCHEMA = JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8'));
const DRAWER_MAP = JSON.parse(fs.readFileSync(MAP_PATH, 'utf8'));

export const FIELD_NAMES = Object.keys(FIELD_SCHEMA.properties);
export const FIELD_DRAWER_MAP = DRAWER_MAP.mappings;

const PENDING_COLUMNS = new Set([
  FIELD_NAMES.indexOf('order_sensitivity_check'),
  FIELD_NAMES.indexOf('verification_status'),
]);

function sha256(text) {
  return crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

function blocked(code, response, details = []) {
  return {
    gate: 'ONE_WAY_ENTRY',
    status: 'BLOCKED',
    code,
    response,
    details,
    entry_cleared: false,
    work_may_start: false,
    handoff: null,
  };
}

/** Parse CSV without adding a package dependency. */
export function parseCsv(source) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];

    if (quoted) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      quoted = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      row.push(field);
      if (!(row.length === 1 && row[0] === '')) rows.push(row);
      row = [];
      field = '';
      if (ch === '\r' && source[i + 1] === '\n') i += 1;
    } else {
      field += ch;
    }
  }

  if (quoted) throw new Error('CSV contains an unterminated quoted field.');
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (!(row.length === 1 && row[0] === '')) rows.push(row);
  }

  return rows;
}

function isPreparedBlankRow(row) {
  return row.every((value, index) =>
    value === '' || (PENDING_COLUMNS.has(index) && value === 'PENDING'),
  );
}

/**
 * Validate the exact ordered 54-column sheet.
 * Header-only is a valid zero-event baseline.
 * Formula-only PENDING template rows are scaffolding, not event records.
 */
export function validate54DataSheet(csvText) {
  let rows;
  try {
    rows = parseCsv(csvText);
  } catch (error) {
    return { ok: false, errors: [error.message] };
  }

  if (rows.length === 0) {
    return { ok: false, errors: ['The 54_DATA_SHEET file is empty.'] };
  }

  const headers = [...rows[0]];
  if (headers.length > 0) headers[0] = headers[0].replace(/^\uFEFF/, '');

  const errors = [];
  if (headers.length !== 54) {
    errors.push('Expected exactly 54 columns; received ' + headers.length + '.');
  }

  const max = Math.max(headers.length, FIELD_NAMES.length);
  for (let i = 0; i < max; i += 1) {
    if (headers[i] !== FIELD_NAMES[i]) {
      errors.push(
        'Column ' + (i + 1) + ' must be "' + String(FIELD_NAMES[i]) +
        '"; received "' + String(headers[i]) + '".',
      );
    }
  }

  if (errors.length) return { ok: false, errors };

  const records = [];
  let preparedBlankRowsIgnored = 0;

  for (let index = 1; index < rows.length; index += 1) {
    const candidate = rows[index];

    if (candidate.length === 1 && candidate[0] === '') continue;
    if (candidate.length !== 54) {
      errors.push(
        'Data row ' + (index + 1) + ' has ' + candidate.length +
        ' cells; expected 54.',
      );
      continue;
    }

    if (isPreparedBlankRow(candidate)) {
      preparedBlankRowsIgnored += 1;
      continue;
    }

    records.push(candidate);
  }

  return {
    ok: errors.length === 0,
    errors,
    headers,
    records,
    record_count: records.length,
    prepared_blank_rows_ignored: preparedBlankRowsIgnored,
    field_count: 54,
  };
}

/**
 * The gate returns BLOCKED with no handoff unless every precondition is met.
 * expectedRulesSha256 must come from the operator's trusted, deployment-specific
 * channel; computing it from the same untrusted file is not an authenticity check.
 */
export function buildEntryGate({
  deploymentId,
  deploymentRulesText,
  expectedRulesSha256,
  dataSheetText,
  dataSheetName = '54_DATA_SHEET.csv',
} = {}) {
  // The required-variable stop has priority over all other checks.
  if (typeof dataSheetText !== 'string' || dataSheetText.trim().length === 0) {
    return blocked(
      'MISSING_54_DATA_SHEET',
      'EXPECTING 54 DATA SHEET',
      ['Required variable 54_DATA_SHEET is unfulfilled. No handoff is produced.'],
    );
  }

  if (typeof deploymentRulesText !== 'string' || deploymentRulesText.trim().length === 0) {
    return blocked(
      'MISSING_DEPLOYMENT_RULES',
      'EXPECTING DEPLOYMENT-SPECIFIC RULES',
      ['No repository-wide or default rulebook is substituted.'],
    );
  }

  if (typeof expectedRulesSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(expectedRulesSha256)) {
    return blocked(
      'MISSING_DEPLOYMENT_RULES_PIN',
      'EXPECTING DEPLOYMENT-SPECIFIC RULES SHA-256 PIN',
      ['Supply the expected digest from the trusted channel for this deployment.'],
    );
  }

  if (typeof deploymentId !== 'string' || deploymentId.trim().length === 0) {
    return blocked('MISSING_DEPLOYMENT_ID', 'EXPECTING DEPLOYMENT ID');
  }

  const actualRulesSha256 = sha256(deploymentRulesText);
  if (actualRulesSha256 !== expectedRulesSha256.toLowerCase()) {
    return blocked(
      'DEPLOYMENT_RULES_HASH_MISMATCH',
      'DEPLOYMENT RULES DO NOT MATCH THE SUPPLIED DEPLOYMENT PIN',
      ['Expected ' + expectedRulesSha256.toLowerCase(), 'Actual ' + actualRulesSha256],
    );
  }

  const sheet = validate54DataSheet(dataSheetText);
  if (!sheet.ok) {
    return blocked(
      'INVALID_54_DATA_SHEET',
      '54 DATA SHEET INVALID — EXPECTING THE EXACT 54-COLUMN TOKEN LOG SHEET',
      sheet.errors,
    );
  }

  const dataSheetSha256 = sha256(dataSheetText);

  return {
    gate: 'ONE_WAY_ENTRY',
    status: 'READY_FOR_WORK',
    code: 'ENTRY_CLEARED',
    entry_cleared: true,
    work_may_start: true,
    deployment_id: deploymentId.trim(),
    handoff: {
      deployment_id: deploymentId.trim(),
      deployment_rules: {
        sha256: actualRulesSha256,
        text: deploymentRulesText,
      },
      '54_DATA_SHEET': {
        filename: path.basename(dataSheetName),
        sha256: dataSheetSha256,
        field_count: 54,
        headers: sheet.headers,
        records: sheet.records,
        record_count: sheet.record_count,
        prepared_blank_rows_ignored: sheet.prepared_blank_rows_ignored,
        raw_csv: dataSheetText,
        empty_sheet_is_valid: true,
      },
      field_schema: FIELD_SCHEMA,
      field_drawer_map: FIELD_DRAWER_MAP,
      boundary: {
        source_data_modified: false,
        repository_write_permission_granted: false,
        rules_trust_scope: 'this deployment only',
        note: 'This is the exact read-only baseline for the next task. Changes must leave through the separate validator/operator review path.',
      },
    },
  };
}

function parseOptions(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith('--')) throw new Error('Unexpected argument: ' + key);
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) {
      options[key] = '';
    } else {
      options[key] = value;
      i += 1;
    }
  }
  return options;
}

function readIfPresent(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0) return undefined;
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

function runCli(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(
      'Usage:\n' +
      '  node validator/entry-gate.mjs --deployment-id ID --rules DEPLOYMENT_RULES.md ' +
      '--rules-sha256 TRUSTED_PER_DEPLOYMENT_SHA256 --sheet "Token Log.csv"\n\n' +
      'The --rules-sha256 value must be supplied from the trusted channel for that deployment.\n' +
      'Export only the workbook Token Log sheet as CSV. A header-only 54-column CSV is valid.\n',
    );
    return 0;
  }

  let options;
  try {
    options = parseOptions(argv);
  } catch (error) {
    process.stdout.write(JSON.stringify(blocked('INVALID_ARGUMENTS', error.message), null, 2) + '\n');
    return 2;
  }

  const result = buildEntryGate({
    deploymentId: options['--deployment-id'],
    deploymentRulesText: readIfPresent(options['--rules']),
    expectedRulesSha256: options['--rules-sha256'],
    dataSheetText: readIfPresent(options['--sheet']),
    dataSheetName: options['--sheet'] || '54_DATA_SHEET.csv',
  });

  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  return result.status === 'READY_FOR_WORK' ? 0 : 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runCli(process.argv.slice(2));
}
