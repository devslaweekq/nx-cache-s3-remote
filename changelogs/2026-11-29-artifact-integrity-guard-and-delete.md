# Changelog

## [1.4.0] - 2026-11-29

### Added

### Artifact integrity guard on PUT and GET (`src/app.ts`)
A single truncated upload used to poison its hash forever: the server streamed the
incoming PUT body straight into S3 without verifying that the received bytes matched
the declared `Content-Length`, and because an existing hash is never overwritten
(`409`), every later CI run for that hash read the truncated blob and failed with
Nx's `Failed to read entry from tarball` until the object was removed from the bucket
by hand. In one real incident three hashes written by the same CI run kept failing
every run of a PR until the objects were deleted manually.

Both directions are now guarded, and the artifact format is enforced:

* `PUT /v1/cache/:hash` buffers the upload (bounded by `MAX_UPLOAD_BYTES`), verifies
  that the received byte count equals the declared `Content-Length` — a mismatch
  answers `400` and stores nothing, so the hash stays free for a healthy retry —
  and validates the payload as a real gzip stream (gzip magic plus full gunzip,
  including the CRC trailer). Nx artifacts are always gzipped tarballs (verified
  against a live Nx 23 client: gzip magic `1f 8b`, inner entries `terminalOutput`
  and `code`), so garbage and truncated uploads are rejected before they reach S3.
* `GET /v1/cache/:hash` reads the object and runs the same validation; if the blob
  is corrupt it logs a `WARN`, deletes the object from the bucket, and answers
  `404`. Nx treats a `404` as a cache miss and runs the task for real, so a
  poisoned hash now self-heals on first touch instead of failing forever.
* Uploads are buffered in memory to be validated, so `MAX_UPLOAD_BYTES` now also
  bounds memory. The default shrinks from 500 MiB to 64 MiB — still orders of
  magnitude above production artifacts, which are KB-scale.

### `DELETE /v1/cache/:hash` (`src/app.ts`, `src/s3.ts`)
New ops endpoint (same bearer token) to drop a single hash without bucket
credentials: with `409`-immutability the bucket used to be the only place a corrupt
entry could be removed from. Answers `404` when the hash does not exist. The
`GET`-side auto-purge makes it rarely necessary, but manual cleanup stays possible
from anywhere the token is known.

### Tests
17 tests in `src/app.test.ts` (was 9): truncated uploads never reach the store,
non-gzip and CRC-broken bodies are rejected on `PUT` and purged on `GET`, `DELETE`
happy/404/malformed-hash paths, and the existing routing/auth/size-limit coverage
reworked for gzip artifact fixtures.
