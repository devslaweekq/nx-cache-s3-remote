import express, { type Express } from 'express';
import { gunzipSync } from 'node:zlib';
import { checkBucketAccess, deleteObject, getObject, headObject, putObject } from './s3.ts';
import { requireBearerToken } from './auth.ts';
import { describeError, log } from './logger.ts';

export interface CacheStore {
  headObject: typeof headObject;
  getObject: typeof getObject;
  putObject: typeof putObject;
  deleteObject: typeof deleteObject;
  checkBucketAccess: typeof checkBucketAccess;
}

const defaultStore: CacheStore = { headObject, getObject, putObject, deleteObject, checkBucketAccess };

const HASH_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

class BodyTooLargeError extends Error {}

// A stored blob that Nx cannot extract poisons its hash forever (the server never
// overwrites an existing hash), and today that means every CI run for that hash
// fails until someone edits the bucket by hand. Both guards below — a length
// check before the upload is committed and a gzip integrity check on every read —
// exist to make that state unreachable.
class ArtifactError extends Error {}

function text(res: express.Response, status: number, body: string): void {
  res.status(status).type('text/plain').send(body);
}

// Resolves with everything the client sent, whether the body ends cleanly or the
// connection drops mid-upload (a truncated upload resolves with a partial buffer
// so the length check can reject it). Rejects only on a socket error or when the
// client tries to sneak more than maxBytes past the declared limit.
function collectRequestBody(req: express.Request, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    const finish = () => resolve(Buffer.concat(chunks));
    req.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > maxBytes) {
        reject(new BodyTooLargeError());
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', finish);
    // A premature client FIN aborts the body without 'end'; the partial buffer
    // is exactly what the Content-Length check needs to see.
    req.on('close', () => {
      if (!req.readableEnded) {
        finish();
      }
    });
    req.on('error', reject);
  });
}

function validateArtifact(body: Buffer): void {
  if (body.length === 0) {
    throw new ArtifactError('artifact is empty');
  }
  // Nx artifacts are gzipped tarballs (verified against a live Nx 23 client:
  // gzip magic 1f 8b, inner entries terminalOutput + code).
  if (body[0] !== 0x1f || body[1] !== 0x8b) {
    throw new ArtifactError('artifact is not gzip-compressed');
  }
  // gunzip verifies the whole stream, including the CRC trailer — a gzip header
  // followed by truncated or shuffled bytes fails here.
  try {
    gunzipSync(body);
  } catch {
    throw new ArtifactError('artifact gzip stream is corrupt');
  }
}

// store defaults to the real S3-backed implementation; tests inject a fake
// to exercise routing/validation without touching S3.
export function createApp(store: CacheStore = defaultStore): Express {
  // Read per-call (not at module scope) so tests can flip it without reimporting.
  const maxUploadBytes = Number(process.env.MAX_UPLOAD_BYTES) || 64 * 1024 * 1024;

  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    const startedAt = performance.now();
    // 'close' fires after a normal finish and also when the connection drops, so it is the
    // one place that sees every request, including those the client gave up on.
    res.on('close', () => {
      const line = `${req.method} ${req.path} ${res.statusCode} ${Math.round(performance.now() - startedAt)}ms`;
      if (!res.writableFinished) {
        log('WARN', `${line} connection closed before the response was sent`);
      } else if (res.statusCode >= 500) {
        log('ERROR', line);
      } else if (!req.path.startsWith('/health') || res.statusCode >= 400) {
        // Successful liveness/readiness probes are most of the traffic — skip them.
        log('INFO', line);
      }
    });
    next();
  });

  app.get('/health', (req, res) => text(res, 200, 'OK'));

  // Separate from /health (liveness) so a transient S3 outage doesn't get the
  // container killed by a liveness probe — wire this into a readiness probe instead.
  app.get('/health/ready', async (req, res) => {
    const bucketReachable = await store.checkBucketAccess();
    if (!bucketReachable) {
      return text(res, 503, 'S3 bucket unreachable');
    }
    text(res, 200, 'OK');
  });

  app.use('/v1/cache/:hash', requireBearerToken);

  app.get('/v1/cache/:hash', async (req, res) => {
    const { hash } = req.params;
    if (!HASH_PATTERN.test(hash)) {
      return text(res, 400, 'Invalid hash');
    }

    try {
      const body = await store.getObject(hash);
      try {
        validateArtifact(body);
      } catch (err: unknown) {
        // Purge instead of streaming poison: Nx would fail extraction and treat the
        // task as failed; a 404 it treats as a cache miss and runs the task for real.
        log('WARN', `GET ${req.path}: corrupt artifact (${describeError(err)}), purging ${body.length} bytes`);
        try {
          await store.deleteObject(hash);
        } catch (purgeErr: unknown) {
          log('ERROR', `GET ${req.path}: purge of the corrupt artifact failed: ${describeError(purgeErr)}`);
        }
        return text(res, 404, 'The record was not found');
      }
      res.status(200);
      res.set('Content-Type', 'application/octet-stream');
      res.set('Content-Length', String(body.length));
      res.send(body);
    } catch (err: unknown) {
      const httpStatusCode = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
      const name = (err as { name?: string })?.name;
      if (name === 'NoSuchKey' || httpStatusCode === 404) {
        return text(res, 404, 'The record was not found');
      }
      log('ERROR', `GET ${req.path} failed: ${describeError(err)}`);
      text(res, 500, 'Internal error');
    }
  });

  app.put('/v1/cache/:hash', async (req, res) => {
    const { hash } = req.params;
    if (!HASH_PATTERN.test(hash)) {
      return text(res, 400, 'Invalid hash');
    }

    const contentLength = Number(req.headers['content-length']);
    if (!contentLength) {
      return text(res, 400, 'Content-Length header is required');
    }
    if (contentLength > maxUploadBytes) {
      return text(res, 413, `Upload exceeds the ${maxUploadBytes}-byte limit`);
    }

    try {
      if (await store.headObject(hash)) {
        return text(res, 409, 'Cannot override an existing record');
      }

      const body = await collectRequestBody(req, maxUploadBytes);
      if (body.length !== contentLength) {
        // The truncated-upload case: commit nothing, the hash stays free for a
        // healthy retry instead of storing bytes Nx will fail to extract.
        return text(res, 400, `Received ${body.length} bytes, Content-Length says ${contentLength}`);
      }

      try {
        validateArtifact(body);
      } catch (err: unknown) {
        return text(res, 400, `Invalid artifact: ${(err as Error).message}`);
      }

      await store.putObject(hash, body);
      text(res, 200, 'OK');
    } catch (err: unknown) {
      if (err instanceof BodyTooLargeError) {
        return text(res, 413, `Upload exceeds the ${maxUploadBytes}-byte limit`);
      }
      log('ERROR', `PUT ${req.path} failed: ${describeError(err)}`);
      text(res, 500, 'Internal error');
    }
  });

  // Ops escape hatch for poisoned hashes: today the only way to drop a corrupt
  // entry is bucket credentials, which CI operators don't (and shouldn't) have.
  app.delete('/v1/cache/:hash', async (req, res) => {
    const { hash } = req.params;
    if (!HASH_PATTERN.test(hash)) {
      return text(res, 400, 'Invalid hash');
    }

    try {
      if (!(await store.headObject(hash))) {
        return text(res, 404, 'The record was not found');
      }
      await store.deleteObject(hash);
      text(res, 200, 'Deleted');
    } catch (err: unknown) {
      log('ERROR', `DELETE ${req.path} failed: ${describeError(err)}`);
      text(res, 500, 'Internal error');
    }
  });

  // Safety net for anything a route handler didn't catch itself (e.g. a
  // rejected promise Express 5 forwards here automatically).
  app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) {
      return next(err);
    }
    log('ERROR', `Unhandled error on ${req.method} ${req.path}: ${describeError(err)}`);
    text(res, 500, 'Internal error');
  });

  return app;
}
