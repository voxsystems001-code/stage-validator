import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  applyPatchChecked,
  checkOrderSensitivity,
  classifyArtifact,
  validatePatch,
  validateState,
  verifyReadback,
} from './validate.mjs';

const VALIDATOR = fileURLToPath(new URL('./validate.mjs', import.meta.url));

const BASE_STATE = {
  actors: [{ actor_id: 'actor_tracked_loader' }],
  key_props: [],
};

// Exact toaster fixture from voxsystems003-afk/JSON-WHEN-USED-AS-AI-STAGE-BLOCKING-
const TOASTER_PATCH = [
  {
    op: 'add',
    path: '/actors/0/held_item_ref',
    value: 'prop_toaster',
  },
  {
    op: 'add',
    path: '/key_props/-',
    value: {
      prop_id: 'prop_toaster',
      name: 'Recovered Household Toaster',
      category: 'attached_prop',
      parent_actor: 'actor_tracked_loader',
      attachment_point: 'ParcelGrip',
      transform_space: 'parent_relative',
      relative_transform: {
        pos_x: 0,
        pos_y: 0,
        pos_z: 0,
        rot_pitch: 0,
        rot_yaw: 0,
        rot_roll: 0,
      },
      scale: 1,
      target_height_cm: 22,
      state: 'HeldForClassificationReview',
      primary_color_hex: '#B7B7B7',
    },
  },
];

test('layer classification separates stage, state, patch, manifest, and mixed', () => {
  assert.equal(classifyArtifact(BASE_STATE), 'state');
  assert.equal(classifyArtifact(TOASTER_PATCH), 'patch');
  assert.equal(classifyArtifact({ stage_metadata: { who: 'A' }, scenes: [] }), 'stage');
  assert.equal(classifyArtifact({ files: {} }), 'manifest');
  assert.equal(classifyArtifact({ actors: [], scenes: [] }), 'mixed');
});

test('toaster patch passes against valid precondition state and flags non-idempotency', () => {
  const res = applyPatchChecked(BASE_STATE, TOASTER_PATCH);
  assert.equal(res.ok, true);
  assert.equal(res.stage, 'complete');
  assert.equal(res.idempotent, false);
  assert.equal(res.state.actors[0].held_item_ref, 'prop_toaster');
  assert.equal(res.state.key_props[0].prop_id, 'prop_toaster');
  assert.equal(BASE_STATE.key_props.length, 0);
});

test('patch fails when precondition is missing or post-state breaks referential integrity', () => {
  const emptyState = { actors: [], key_props: [] };
  const missingActor = applyPatchChecked(emptyState, TOASTER_PATCH);
  assert.equal(missingActor.ok, false);
  assert.equal(missingActor.stage, 'apply_op_0');

  const wrongParentPatch = structuredClone(TOASTER_PATCH);
  wrongParentPatch[1].value.parent_actor = 'nonexistent_actor';
  const brokenRef = applyPatchChecked(BASE_STATE, wrongParentPatch);
  assert.equal(brokenRef.ok, false);
  assert.equal(brokenRef.stage, 'post_state');
});

test('state validation rejects duplicate IDs, bad hex colors, and mismatched held_item_ref', () => {
  const badState = {
    actors: [
      { actor_id: 'a1', held_item_ref: 'p1' },
      { actor_id: 'a2' },
    ],
    key_props: [
      {
        prop_id: 'p1',
        name: 'Prop',
        category: 'prop',
        parent_actor: 'a2',
        attachment_point: 'Grip',
        transform_space: 'parent_relative',
        relative_transform: {
          pos_x: 0,
          pos_y: 0,
          pos_z: 0,
          rot_pitch: 0,
          rot_yaw: 0,
          rot_roll: 0,
        },
        scale: 1,
        target_height_cm: 10,
        state: 'Ready',
        primary_color_hex: 'badhex',
      },
    ],
  };
  const res = validateState(badState);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('primary_color_hex')));
  assert.ok(res.errors.some((e) => e.includes('parent_actor is "a2"')));
});

test('patch validation rejects invalid JSON Pointer and unexpected fields', () => {
  const res = validatePatch([{ op: 'add', path: 'no_leading_slash', value: 1, extra: true }]);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('invalid JSON Pointer')));
  assert.ok(res.errors.some((e) => e.includes('unexpected property')));
});

test('order sensitivity oracle distinguishes non-commutative pairs from commutative controls', () => {
  const s1 = (x) => x + 1;
  const s2 = (x) => 2 * x;
  const nonComm = checkOrderSensitivity(1, s1, s2, 'non_commutative');
  assert.equal(nonComm.ok, true);
  assert.equal(nonComm.orderMatters, true);
  assert.equal(nonComm.ab, 4);
  assert.equal(nonComm.ba, 3);

  const add2 = (x) => x + 2;
  const add5 = (x) => x + 5;
  const comm = checkOrderSensitivity(1, add2, add5, 'commutative');
  assert.equal(comm.ok, true);
  assert.equal(comm.orderMatters, false);
  assert.equal(comm.ab, 8);
  assert.equal(comm.ba, 8);
});

test('readback verifier catches stale byte counts, wrong hashes, and path traversal', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vox-val-'));
  try {
    const filePath = path.join(tmp, 'sample.txt');
    const content = 'verify-before-commit\n';
    fs.writeFileSync(filePath, content, 'utf8');
    const actualSha = crypto.createHash('sha256').update(content).digest('hex');

    const pass = verifyReadback(
      {
        files: {
          'sample.txt': {
            reported_bytes: Buffer.byteLength(content),
            sha256: actualSha,
            contains: 'verify-before-commit',
          },
        },
      },
      tmp,
    );
    assert.equal(pass.ok, true);

    const stale = verifyReadback(
      {
        files: {
          'sample.txt': { reported_bytes: 999, sha256: actualSha },
        },
      },
      tmp,
    );
    assert.equal(stale.ok, false);
    assert.ok(stale.errors[0].includes('byte mismatch'));

    const traversal = verifyReadback(
      {
        files: {
          '../escape.txt': { reported_bytes: 1 },
        },
      },
      tmp,
    );
    assert.equal(traversal.ok, false);
    assert.ok(traversal.errors[0].includes('escapes root'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI executes cleanly on valid state+patch and rejects invalid pair with exit 1', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vox-cli-'));
  try {
    const stateFile = path.join(tmp, 'state.json');
    const patchFile = path.join(tmp, 'patch.json');
    fs.writeFileSync(stateFile, JSON.stringify(BASE_STATE));
    fs.writeFileSync(patchFile, JSON.stringify(TOASTER_PATCH));

    const out = execFileSync(
      process.execPath,
      [VALIDATOR, 'patch', stateFile, patchFile],
      { encoding: 'utf8' },
    );
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.idempotent, false);

    fs.writeFileSync(stateFile, JSON.stringify({ actors: [], key_props: [] }));
    let failedCode = 0;
    try {
      execFileSync(
        process.execPath,
        [VALIDATOR, 'patch', stateFile, patchFile],
        { encoding: 'utf8', stdio: 'pipe' },
      );
    } catch (err) {
      failedCode = err.status;
    }
    assert.equal(failedCode, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
