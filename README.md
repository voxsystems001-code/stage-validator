
stage-validator

A zero-dependency, deterministic Node.js validator for JSON scene state, patches and file manifests. It makes no network or AI calls.

It checks structure and integrity. It does not judge what the content means.

What it checks
Layer separation: tells stage, state, patch and manifest documents apart, and flags mixed ones.
Scene state: structure and two-way references between actors and props.
Patches: RFC 6902 preconditions, then the state rules again after patching.
Order sensitivity: compares A→B with B→A (library function checkOrderSensitivity).
Readback: compares files on disk with the byte count, SHA-256 or substring a manifest claims.
Drawer catalog: requires 54 drawers with IDs D001 to D054.
Usage
sh
node validator/validate.mjs state <state.json>
node validator/validate.mjs patch <state.json> <patch.json>
node validator/validate.mjs readback <manifest.json> [rootDir]
node validator/validate.mjs catalog <drawer-catalog.json>
node --test validator/validate.test.mjs

Exit codes: 0 pass, 1 validation failed, 2 usage or read error.

Known limits
Readback follows symlinks, so a link inside the root can point to a file outside it and still pass.
A manifest entry with no byte count, hash or substring passes if the file exists.
The catalog check has no tests.
One-way entry gate
The repository now includes a fail-closed entry gate. It requires a deployment ID, a deployment-specific rules file, a separately supplied SHA-256 pin for those exact rule bytes, and a CSV export of the Token Log worksheet.

The gate does not load VOX_MANIFEST.md as a universal rulebook. Missing 54_DATA_SHEET returns BLOCKED / EXPECTING 54 DATA SHEET with no handoff. A header-only 54-column sheet is a valid zero-event baseline; prepared formula-only PENDING template rows are not counted as events.

Usage:
node validator/entry-gate.mjs --deployment-id ID --rules DEPLOYMENT_RULES.md --rules-sha256 TRUSTED_DEPLOYMENT_SHA256 --sheet "Token Log.csv"

Only READY_FOR_WORK includes the exact deployment rules, sheet bytes, parsed records, complete 54-field schema with descriptions/guidance, and D001-D054 field map for the next task. The gate is read-only and does not grant repository write permission.

Important: the CLI enforces this boundary only when the caller runs it before starting the next task. The gateway- HTML page has not yet been wired to this CLI or a local orchestrator, so this does not yet force arbitrary models or direct GitHub visitors through the gate.

Tests:
node --test validator/*.test.mjs

Design goal (not implemented here)

The validator is intended to serve a three-part retrieval architecture:

Part	Role
B: Authority	The source documents, such as regulations, bylaws or character bibles
A: Indexer (R.U.D.I.)	Versions and hashes those documents and returns the relevant clauses
C: Interface (LLM)	Turns a plain-language question into a request to A and words the answer. It never reads B directly

The intended behavior is that answers cite the version and hash of each rule used, and that the system abstains (∅) when a required rule is missing.

A matching hash would show that a cited document is unaltered. It would not show that the model read it correctly or that the answer is right. This is not legal or medical advice, and it is not a compliance certific
