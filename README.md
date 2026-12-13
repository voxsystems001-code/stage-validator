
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
Design goal (not implemented here)

The validator is intended to serve a three-part retrieval architecture:

Part	Role
B: Authority	The source documents, such as regulations, bylaws or character bibles
A: Indexer (R.U.D.I.)	Versions and hashes those documents and returns the relevant clauses
C: Interface (LLM)	Turns a plain-language question into a request to A and words the answer. It never reads B directly

The intended behavior is that answers cite the version and hash of each rule used, and that the system abstains (∅) when a required rule is missing.

A matching hash would show that a cited document is unaltered. It would not show that the model read it correctly or that the answer is right. This is not legal or medical advice, and it is not a compliance certific
