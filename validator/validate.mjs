#!/usr/bin/env node
/**
 * Zero-dependency deterministic validator.
 * Checks four invariants with no external packages or network/AI calls:
 *   1. Layer separation (stage vs. state vs. patch vs. manifest)
 *   2. Scene-state structural & bidirectional referential integrity
 *   3. RFC 6902 JSON Patch precondition & post-patch invariant checks
 *   4. Order sensitivity (AB vs. BA) & file readback verification
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const JSON_POINTER_RE = /^(?:\/(?:[^~/]|~[01])*)*$/;
const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;
const VALID_OPS = new Set(['add', 'remove', 'replace', 'move', 'copy', 'test']);
const TRANSFORM_KEYS = ['pos_x', 'pos_y', 'pos_z', 'rot_pitch', 'rot_yaw', 'rot_roll'];

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function deepClone(v) {
  return structuredClone(v);
}

export function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === 'object') {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (!Object.prototype.hasOwnProperty.call(b, k) || !deepEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

export function classifyArtifact(doc) {
  if (Array.isArray(doc)) {
    return doc.length > 0 && doc.every((x) => isPlainObject(x) && 'op' in x)
      ? 'patch'
      : 'unknown';
  }
  if (!isPlainObject(doc)) return 'unknown';

  const hasStage =
    'stage_metadata' in doc || 'post_stage_runtime' in doc || 'scenes' in doc;
  const hasState = 'actors' in doc || 'key_props' in doc;
  const hasManifest = 'files' in doc && isPlainObject(doc.files);

  const count = Number(hasStage) + Number(hasState) + Number(hasManifest);
  if (count > 1) return 'mixed';
  if (hasStage) return 'stage';
  if (hasState) return 'state';
  if (hasManifest) return 'manifest';
  return 'unknown';
}

export function validateState(doc) {
  const errors = [];
  if (!isPlainObject(doc)) {
    return { ok: false, errors: ['State document must be a JSON object.'] };
  }
  if (!Array.isArray(doc.actors)) errors.push('Missing or non-array "actors".');
  if (!Array.isArray(doc.key_props)) errors.push('Missing or non-array "key_props".');
  if (errors.length) return { ok: false, errors };

  const actorIds = new Set();
  const actorHeld = new Map();

  doc.actors.forEach((actor, idx) => {
    const prefix = `actors[${idx}]`;
    if (!isPlainObject(actor)) {
      errors.push(`${prefix}: must be an object.`);
      return;
    }
    if (typeof actor.actor_id !== 'string' || actor.actor_id.length === 0) {
      errors.push(`${prefix}.actor_id: must be a non-empty string.`);
      return;
    }
    if (actorIds.has(actor.actor_id)) {
      errors.push(`${prefix}.actor_id: duplicate "${actor.actor_id}".`);
    } else {
      actorIds.add(actor.actor_id);
    }
    if ('held_item_ref' in actor) {
      if (typeof actor.held_item_ref !== 'string' || actor.held_item_ref.length === 0) {
        errors.push(`${prefix}.held_item_ref: must be a non-empty string.`);
      } else {
        actorHeld.set(actor.actor_id, actor.held_item_ref);
      }
    }
  });

  const propIds = new Set();
  const propParents = new Map();
  const requiredPropKeys = [
    'prop_id',
    'name',
    'category',
    'parent_actor',
    'attachment_point',
    'transform_space',
    'relative_transform',
    'scale',
    'target_height_cm',
    'state',
    'primary_color_hex',
  ];

  doc.key_props.forEach((prop, idx) => {
    const prefix = `key_props[${idx}]`;
    if (!isPlainObject(prop)) {
      errors.push(`${prefix}: must be an object.`);
      return;
    }
    for (const key of Object.keys(prop)) {
      if (!requiredPropKeys.includes(key)) {
        errors.push(`${prefix}.${key}: unexpected property.`);
      }
    }
    for (const key of requiredPropKeys) {
      if (!(key in prop)) errors.push(`${prefix}.${key}: missing required field.`);
    }

    for (const strKey of ['prop_id', 'name', 'category', 'parent_actor', 'attachment_point', 'state']) {
      if (strKey in prop && (typeof prop[strKey] !== 'string' || prop[strKey].length === 0)) {
        errors.push(`${prefix}.${strKey}: must be a non-empty string.`);
      }
    }

    if (typeof prop.prop_id === 'string' && prop.prop_id.length > 0) {
      if (propIds.has(prop.prop_id)) {
        errors.push(`${prefix}.prop_id: duplicate "${prop.prop_id}".`);
      } else {
        propIds.add(prop.prop_id);
        if (typeof prop.parent_actor === 'string') {
          propParents.set(prop.prop_id, prop.parent_actor);
        }
      }
    }

    if (
      'transform_space' in prop &&
      prop.transform_space !== 'parent_relative' &&
      prop.transform_space !== 'world'
    ) {
      errors.push(`${prefix}.transform_space: must be "parent_relative" or "world".`);
    }

    if ('relative_transform' in prop) {
      const rt = prop.relative_transform;
      if (!isPlainObject(rt)) {
        errors.push(`${prefix}.relative_transform: must be an object.`);
      } else {
        for (const k of Object.keys(rt)) {
          if (!TRANSFORM_KEYS.includes(k)) {
            errors.push(`${prefix}.relative_transform.${k}: unexpected property.`);
          }
        }
        for (const k of TRANSFORM_KEYS) {
          if (typeof rt[k] !== 'number' || !Number.isFinite(rt[k])) {
            errors.push(`${prefix}.relative_transform.${k}: must be a finite number.`);
          }
        }
      }
    }

    for (const numKey of ['scale', 'target_height_cm']) {
      if (numKey in prop && (typeof prop[numKey] !== 'number' || !Number.isFinite(prop[numKey]) || prop[numKey] <= 0)) {
        errors.push(`${prefix}.${numKey}: must be > 0.`);
      }
    }

    if ('primary_color_hex' in prop && (typeof prop.primary_color_hex !== 'string' || !HEX_COLOR_RE.test(prop.primary_color_hex))) {
      errors.push(`${prefix}.primary_color_hex: must match #RRGGBB.`);
    }

    if (typeof prop.parent_actor === 'string' && prop.parent_actor.length > 0 && !actorIds.has(prop.parent_actor)) {
      errors.push(`${prefix}.parent_actor: "${prop.parent_actor}" does not exist in actors.`);
    }
  });

  // Bidirectional consistency: held_item_ref -> prop_id and prop.parent_actor === actor_id
  for (const [actorId, heldPropId] of actorHeld.entries()) {
    if (!propIds.has(heldPropId)) {
      errors.push(`actor "${actorId}" held_item_ref "${heldPropId}" does not exist in key_props.`);
    } else if (propParents.get(heldPropId) !== actorId) {
      errors.push(
        `actor "${actorId}" holds "${heldPropId}", whose parent_actor is "${propParents.get(heldPropId)}".`,
      );
    }
  }

  return { ok: errors.length === 0, errors };
}

export function validatePatch(patch) {
  const errors = [];
  if (!Array.isArray(patch) || patch.length === 0) {
    return { ok: false, errors: ['JSON Patch must be a non-empty array.'] };
  }

  patch.forEach((opObj, idx) => {
    const prefix = `patch[${idx}]`;
    if (!isPlainObject(opObj)) {
      errors.push(`${prefix}: operation must be an object.`);
      return;
    }
    if (typeof opObj.op !== 'string' || !VALID_OPS.has(opObj.op)) {
      errors.push(`${prefix}.op: invalid operation "${String(opObj.op)}".`);
      return;
    }
    if (typeof opObj.path !== 'string' || !JSON_POINTER_RE.test(opObj.path)) {
      errors.push(`${prefix}.path: invalid JSON Pointer "${String(opObj.path)}".`);
    }

    const allowed =
      opObj.op === 'remove'
        ? ['op', 'path']
        : opObj.op === 'move' || opObj.op === 'copy'
          ? ['op', 'path', 'from']
          : ['op', 'path', 'value'];

    for (const k of allowed) {
      if (!(k in opObj)) errors.push(`${prefix}.${k}: required for op "${opObj.op}".`);
    }
    for (const k of Object.keys(opObj)) {
      if (!allowed.includes(k)) errors.push(`${prefix}.${k}: unexpected property.`);
    }
    if ((opObj.op === 'move' || opObj.op === 'copy') && (typeof opObj.from !== 'string' || !JSON_POINTER_RE.test(opObj.from))) {
      errors.push(`${prefix}.from: invalid JSON Pointer "${String(opObj.from)}".`);
    }
  });

  return { ok: errors.length === 0, errors };
}

function parsePointer(pointer) {
  if (pointer === '') return [];
  return pointer
    .slice(1)
    .split('/')
    .map((seg) => seg.replace(/~1/g, '/').replace(/~0/g, '~'));
}

function resolveParent(root, tokens) {
  if (tokens.length === 0) return { parent: null, key: null };
  let cur = root;
  for (let i = 0; i < tokens.length - 1; i++) {
    const t = tokens[i];
    if (Array.isArray(cur)) {
      if (!/^(0|[1-9][0-9]*)$/.test(t)) throw new Error(`Invalid array index "${t}"`);
      const idx = Number(t);
      if (idx >= cur.length) throw new Error(`Array index ${idx} out of bounds`);
      cur = cur[idx];
    } else if (isPlainObject(cur)) {
      if (!(t in cur)) throw new Error(`Missing object key "${t}"`);
      cur = cur[t];
    } else {
      throw new Error(`Cannot traverse non-container at "${t}"`);
    }
  }
  return { parent: cur, key: tokens[tokens.length - 1] };
}

function getAt(root, pointer) {
  const tokens = parsePointer(pointer);
  if (tokens.length === 0) return root;
  const { parent, key } = resolveParent(root, tokens);
  if (Array.isArray(parent)) {
    if (!/^(0|[1-9][0-9]*)$/.test(key)) throw new Error(`Invalid array index "${key}"`);
    const idx = Number(key);
    if (idx >= parent.length) throw new Error(`Array index ${idx} out of bounds`);
    return parent[idx];
  }
  if (isPlainObject(parent)) {
    if (!(key in parent)) throw new Error(`Missing key "${key}"`);
    return parent[key];
  }
  throw new Error('Target parent is not a container');
}

function applySingleOp(root, opObj) {
  const tokens = parsePointer(opObj.path);
  if (tokens.length === 0) {
    if (opObj.op === 'replace' || opObj.op === 'add') return deepClone(opObj.value);
    if (opObj.op === 'test') {
      if (!deepEqual(root, opObj.value)) throw new Error('test failed at root');
      return root;
    }
    throw new Error(`Unsupported root op "${opObj.op}"`);
  }

  const { parent, key } = resolveParent(root, tokens);

  if (opObj.op === 'add') {
    if (Array.isArray(parent)) {
      if (key === '-') {
        parent.push(deepClone(opObj.value));
      } else {
        if (!/^(0|[1-9][0-9]*)$/.test(key)) throw new Error(`Invalid array index "${key}"`);
        const idx = Number(key);
        if (idx > parent.length) throw new Error(`Array index ${idx} out of bounds for add`);
        parent.splice(idx, 0, deepClone(opObj.value));
      }
    } else if (isPlainObject(parent)) {
      parent[key] = deepClone(opObj.value);
    } else {
      throw new Error('Target parent is not a container');
    }
    return root;
  }

  if (opObj.op === 'remove') {
    if (Array.isArray(parent)) {
      if (!/^(0|[1-9][0-9]*)$/.test(key)) throw new Error(`Invalid array index "${key}"`);
      const idx = Number(key);
      if (idx >= parent.length) throw new Error(`Array index ${idx} out of bounds`);
      parent.splice(idx, 1);
    } else if (isPlainObject(parent)) {
      if (!(key in parent)) throw new Error(`Missing key "${key}"`);
      delete parent[key];
    } else {
      throw new Error('Target parent is not a container');
    }
    return root;
  }

  if (opObj.op === 'replace') {
    if (Array.isArray(parent)) {
      if (!/^(0|[1-9][0-9]*)$/.test(key)) throw new Error(`Invalid array index "${key}"`);
      const idx = Number(key);
      if (idx >= parent.length) throw new Error(`Array index ${idx} out of bounds`);
      parent[idx] = deepClone(opObj.value);
    } else if (isPlainObject(parent)) {
      if (!(key in parent)) throw new Error(`Missing key "${key}"`);
      parent[key] = deepClone(opObj.value);
    } else {
      throw new Error('Target parent is not a container');
    }
    return root;
  }

  if (opObj.op === 'test') {
    const actual = getAt(root, opObj.path);
    if (!deepEqual(actual, opObj.value)) {
      throw new Error(`test mismatch at "${opObj.path}"`);
    }
    return root;
  }

  if (opObj.op === 'copy') {
    const val = getAt(root, opObj.from);
    return applySingleOp(root, { op: 'add', path: opObj.path, value: val });
  }

  if (opObj.op === 'move') {
    if (opObj.path === opObj.from) return root;
    if (opObj.path.startsWith(`${opObj.from}/`)) {
      throw new Error(`Cannot move "${opObj.from}" into its own descendant "${opObj.path}"`);
    }
    const val = getAt(root, opObj.from);
    const afterRemove = applySingleOp(root, { op: 'remove', path: opObj.from });
    return applySingleOp(afterRemove, { op: 'add', path: opObj.path, value: val });
  }

  throw new Error(`Unsupported op "${opObj.op}"`);
}

export function applyPatchChecked(state, patch) {
  const preState = validateState(state);
  if (!preState.ok) {
    return { ok: false, stage: 'pre_state', errors: preState.errors, state: null, idempotent: false };
  }
  const patchCheck = validatePatch(patch);
  if (!patchCheck.ok) {
    return { ok: false, stage: 'patch_schema', errors: patchCheck.errors, state: null, idempotent: false };
  }

  let working = deepClone(state);
  for (let i = 0; i < patch.length; i++) {
    try {
      working = applySingleOp(working, patch[i]);
    } catch (err) {
      return {
        ok: false,
        stage: `apply_op_${i}`,
        errors: [`patch[${i}] (${patch[i].op} ${patch[i].path}): ${err.message}`],
        state: null,
        idempotent: false,
      };
    }
  }

  const postState = validateState(working);
  if (!postState.ok) {
    return { ok: false, stage: 'post_state', errors: postState.errors, state: null, idempotent: false };
  }

  // Check replay idempotency without mutating working
  let replayOk = false;
  try {
    let replayed = deepClone(working);
    for (const opObj of patch) {
      replayed = applySingleOp(replayed, opObj);
    }
    replayOk = validateState(replayed).ok && deepEqual(working, replayed);
  } catch {
    replayOk = false;
  }

  return { ok: true, stage: 'complete', errors: [], state: working, idempotent: replayOk };
}

export function checkOrderSensitivity(initialValue, fnA, fnB, expected = 'any') {
  const ab = fnB(fnA(deepClone(initialValue)));
  const ba = fnA(fnB(deepClone(initialValue)));
  const orderMatters = !deepEqual(ab, ba);
  const ok =
    expected === 'any' ||
    (expected === 'non_commutative' && orderMatters) ||
    (expected === 'commutative' && !orderMatters);

  return { ok, orderMatters, expected, ab, ba };
}

export function verifyReadback(manifest, rootDir) {
  const errors = [];
  const checked = [];
  if (!isPlainObject(manifest) || !isPlainObject(manifest.files)) {
    return { ok: false, errors: ['Manifest must contain a "files" object.'], checked };
  }

  const resolvedRoot = path.resolve(rootDir);

  for (const [relPath, spec] of Object.entries(manifest.files)) {
    if (path.isAbsolute(relPath)) {
      errors.push(`${relPath}: absolute paths are rejected.`);
      continue;
    }
    const target = path.resolve(resolvedRoot, relPath);
    if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) {
      errors.push(`${relPath}: path escapes root directory.`);
      continue;
    }
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      errors.push(`${relPath}: file missing on disk.`);
      continue;
    }

    const buf = fs.readFileSync(target);
    const actualBytes = buf.byteLength;
    const actualSha256 = crypto.createHash('sha256').update(buf).digest('hex');

    if (typeof spec?.reported_bytes === 'number' && spec.reported_bytes !== actualBytes) {
      errors.push(`${relPath}: byte mismatch (claimed ${spec.reported_bytes}, actual ${actualBytes}).`);
    }
    if (typeof spec?.sha256 === 'string' && spec.sha256 !== actualSha256) {
      errors.push(`${relPath}: sha256 mismatch (claimed ${spec.sha256}, actual ${actualSha256}).`);
    }
    if (typeof spec?.contains === 'string' && !buf.toString('utf8').includes(spec.contains)) {
      errors.push(`${relPath}: missing expected substring "${spec.contains}".`);
    }

    checked.push({ path: relPath, bytes: actualBytes, sha256: actualSha256 });
  }

  return { ok: errors.length === 0, errors, checked };
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

// --- RUDI CATALOG VALIDATOR ---
export function validateCatalog(doc) {
  const errors = [];
  if (!isPlainObject(doc)) return { ok: false, errors: ['Catalog document must be a JSON object.'] };
  if (doc.catalog_id !== 'RUDI-DRAWER-CATALOG') errors.push('Invalid catalog_id.');
  if (doc.drawer_count !== 54) errors.push(`Invalid drawer_count. Expected 54, got ${doc.drawer_count}.`);

  if (!Array.isArray(doc.drawers) || doc.drawers.length !== 54) {
    errors.push(`Catalog must contain exactly 54 drawers.`);
  } else {
    const drawerIds = new Set();
    doc.drawers.forEach((drawer, idx) => {
      const expectedId = `D${String(idx + 1).padStart(3, '0')}`;
      const drawerId = isPlainObject(drawer) ? drawer.drawer_id : undefined;
      if (drawerId !== expectedId) errors.push(`Drawer at index ${idx} has ID "${drawerId}", expected "${expectedId}".`);
      if (drawerIds.has(drawerId)) errors.push(`Duplicate drawer_id: "${drawerId}".`);
      drawerIds.add(drawerId);

      if (isPlainObject(drawer) && isPlainObject(drawer.contents) && drawer.contents.physical_inspection_status === 'complete') {
        const initializedOn = isPlainObject(drawer.provenance) ? drawer.provenance.initialized_on : undefined;
        if (typeof initializedOn !== 'string' || Number.isNaN(Date.parse(initializedOn))) {
          errors.push(`Drawer ${drawerId} claims "complete" inspection but lacks a valid date.`);
        }
      }
    });
  }
  return { ok: errors.length === 0, errors };
}

function runCli(argv) {
  const [cmd, ...args] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log(
      [
        'Usage:',
        '  node validator/validate.mjs state <state.json>',
        '  node validator/validate.mjs patch <state.json> <patch.json>',
        '  node validator/validate.mjs readback <manifest.json> [rootDir]',
        '  node validator/validate.mjs catalog <drawer-catalog.json>',
      ].join('\n'),
    );
    return 0;
  }

  try {
    if (cmd === 'state') {
      if (!args[0]) return 2;
      const doc = readJson(args[0]);
      const kind = classifyArtifact(doc);
      if (kind !== 'state') {
        console.error(JSON.stringify({ ok: false, errors: [`Expected state artifact, got "${kind}".`] }, null, 2));
        return 1;
      }
      const res = validateState(doc);
      console.log(JSON.stringify(res, null, 2));
      return res.ok ? 0 : 1;
    }

    if (cmd === 'patch') {
      if (!args[0] || !args[1]) return 2;
      const stateDoc = readJson(args[0]);
      const patchDoc = readJson(args[1]);
      if (classifyArtifact(stateDoc) !== 'state' || classifyArtifact(patchDoc) !== 'patch') {
        console.error(JSON.stringify({ ok: false, errors: ['Layer mismatch: expected (state, patch).'] }, null, 2));
        return 1;
      }
      const res = applyPatchChecked(stateDoc, patchDoc);
      console.log(JSON.stringify({ ok: res.ok, stage: res.stage, idempotent: res.idempotent, errors: res.errors }, null, 2));
      return res.ok ? 0 : 1;
    }

    if (cmd === 'readback') {
      if (!args[0]) return 2;
      const manifest = readJson(args[0]);
      const rootDir = args[1] ?? path.dirname(path.resolve(args[0]));
      const res = verifyReadback(manifest, rootDir);
      console.log(JSON.stringify(res, null, 2));
      return res.ok ? 0 : 1;
    }

    if (cmd === 'catalog') {
      if (!args[0]) return 2;
      const doc = readJson(args[0]);
      const res = validateCatalog(doc);
      console.log(JSON.stringify(res, null, 2));
      return res.ok ? 0 : 1;
    }

    console.error(`Unknown command: ${cmd}`);
    return 2;
  } catch (err) {
    console.error(JSON.stringify({ ok: false, errors: [err.message] }, null, 2));
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runCli(process.argv.slice(2));
}
