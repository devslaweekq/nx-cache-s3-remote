import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { createApp, type CacheStore } from './app.ts';

process.env.CACHE_ACCESS_TOKEN = 'test-token';

// Nx uploads gzipped tarballs (verified against a live Nx 23 client: gzip magic 1f 8b,
// inner entries terminalOutput + code). Every artifact fixture below is a real gzip.
function artifact(payload: string): Buffer {
  return gzipSync(Buffer.from(payload));
}

function fakeStore(overrides: Partial<CacheStore> = {}): CacheStore {
  return {
    headObject: async () => false,
    getObject: async () => {
      throw Object.assign(new Error('not found'), { $metadata: { httpStatusCode: 404 } });
    },
    putObject: async () => {},
    deleteObject: async () => true,
    checkBucketAccess: async () => true,
    ...overrides,
  };
}

async function withServer(store: CacheStore, fn: (baseUrl: string) => Promise<void>): Promise<void> {
  const server = createApp(store).listen(0);
  await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

// fetch() always derives Content-Length from the body, so a deliberate
// header/body mismatch — the truncated-upload case this server guards against —
// needs a raw request.
function rawPut(
  base: string,
  path: string,
  headers: Record<string, string>,
  body: string,
): Promise<{ status: number | undefined }> {
  return new Promise((resolve, reject) => {
    const url = new URL(base + path);
    const req = http.request(url, { method: 'PUT', headers }, res => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode }));
    });
    req.on('error', reject);
    req.setTimeout(2_000, () => req.destroy(new Error('rawPut timeout')));
    req.write(body);
    req.end();
  });
}

test('GET /health returns 200 text/plain, no auth required', async () => {
  await withServer(fakeStore(), async base => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/plain/);
    assert.equal(await res.text(), 'OK');
  });
});

test('GET /health/ready returns 200 when the bucket is reachable', async () => {
  await withServer(fakeStore(), async base => {
    const res = await fetch(`${base}/health/ready`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/plain/);
  });
});

test('GET /health/ready returns 503 when the bucket is unreachable', async () => {
  const store = fakeStore({ checkBucketAccess: async () => false });
  await withServer(store, async base => {
    const res = await fetch(`${base}/health/ready`);
    assert.equal(res.status, 503);
  });
});

test('cache routes reject missing/wrong auth with 401 text/plain', async () => {
  await withServer(fakeStore(), async base => {
    const noAuth = await fetch(`${base}/v1/cache/abc123`);
    assert.equal(noAuth.status, 401);
    assert.match(noAuth.headers.get('content-type') ?? '', /text\/plain/);

    const wrongAuth = await fetch(`${base}/v1/cache/abc123`, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    assert.equal(wrongAuth.status, 401);

    const deleteAuth = await fetch(`${base}/v1/cache/abc123`, { method: 'DELETE' });
    assert.equal(deleteAuth.status, 401);
  });
});

test('GET rejects malformed hash with 400', async () => {
  await withServer(fakeStore(), async base => {
    const res = await fetch(`${base}/v1/cache/not.a.valid.hash`, {
      headers: { Authorization: 'Bearer test-token' },
    });
    assert.equal(res.status, 400);
  });
});

test('GET returns 404 when the store has no object for the hash', async () => {
  await withServer(fakeStore(), async base => {
    const res = await fetch(`${base}/v1/cache/abc123`, {
      headers: { Authorization: 'Bearer test-token' },
    });
    assert.equal(res.status, 404);
  });
});

test('GET returns the stored gzip artifact byte-for-byte', async () => {
  const body = artifact('hello world');
  const store = fakeStore({ getObject: async () => body });
  await withServer(store, async base => {
    const res = await fetch(`${base}/v1/cache/abc123`, {
      headers: { Authorization: 'Bearer test-token' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/octet-stream');
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), body);
  });
});

test('GET returns 404 and purges a stored object that is not gzip', async t => {
  const purged: string[] = [];
  const store = fakeStore({
    getObject: async () => Buffer.from('plain text masquerading as an artifact'),
    deleteObject: async hash => {
      purged.push(hash);
      return true;
    },
  });
  await withServer(store, async base => {
    const res = await fetch(`${base}/v1/cache/abc123`, {
      headers: { Authorization: 'Bearer test-token' },
    });
    assert.equal(res.status, 404);
    assert.deepEqual(purged, ['abc123']);
  });
});

test('GET returns 404 and purges a truncated gzip (CRC does not match)', async t => {
  const purged: string[] = [];
  const truncated = artifact('hello world').subarray(0, -4); // cut off the CRC trailer
  const store = fakeStore({
    getObject: async () => truncated,
    deleteObject: async hash => {
      purged.push(hash);
      return true;
    },
  });
  await withServer(store, async base => {
    const res = await fetch(`${base}/v1/cache/abc123`, {
      headers: { Authorization: 'Bearer test-token' },
    });
    assert.equal(res.status, 404);
    assert.deepEqual(purged, ['abc123']);
  });
});

test('PUT stores a valid gzip artifact, then rejects a re-upload of the same hash with 409', async () => {
  const stored: Buffer[] = [];
  let exists = false;
  const store = fakeStore({
    headObject: async () => exists,
    putObject: async (_hash, body) => {
      stored.push(body);
      exists = true;
    },
  });

  await withServer(store, async base => {
    const first = await fetch(`${base}/v1/cache/abc123`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/octet-stream' },
      body: artifact('artifact-bytes'),
    });
    assert.equal(first.status, 200);
    assert.equal(stored.length, 1);
    assert.deepEqual(stored[0], artifact('artifact-bytes'));

    const second = await fetch(`${base}/v1/cache/abc123`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/octet-stream' },
      body: artifact('artifact-bytes'),
    });
    assert.equal(second.status, 409);
    assert.equal(stored.length, 1);
  });
});

test('PUT rejects a non-gzip body with 400 and stores nothing', async () => {
  const store = fakeStore();
  await withServer(store, async base => {
    const res = await fetch(`${base}/v1/cache/abc123`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer test-token' },
      body: 'artifact-bytes',
    });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /gzip/i);
  });
});

test('PUT rejects a gzip body with a broken CRC tail and stores nothing', async () => {
  const store = fakeStore();
  await withServer(store, async base => {
    const res = await fetch(`${base}/v1/cache/abc123`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer test-token' },
      body: artifact('hello world').subarray(0, -4),
    });
    assert.equal(res.status, 400);
  });
});

test('a truncated upload never reaches the store', async () => {
  const stored: Buffer[] = [];
  const store = fakeStore({ putObject: async (_hash, body) => void stored.push(body) });
  await withServer(store, async base => {
    // The truncated-upload incident: the runner died mid-upload, the declared
    // Content-Length no longer matched the bytes that arrived. The node http
    // server treats a premature client FIN as an aborted body — the 400 may or
    // may not survive the dying socket, but a store call would mean the corrupt
    // bytes got committed, which is the one thing that must never happen.
    const result = await rawPut(
      base,
      '/v1/cache/abc123',
      {
        Authorization: 'Bearer test-token',
        'Content-Length': '100',
        'Content-Type': 'application/octet-stream',
      },
      'short',
    ).catch(error => ({ error }));
    void result;

    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(stored.length, 0);
  });
});

test('PUT rejects uploads over the configured size limit with 413', async () => {
  process.env.MAX_UPLOAD_BYTES = String(artifact('this body is longer than ten bytes').length - 1);
  try {
    await withServer(fakeStore(), async base => {
      const res = await fetch(`${base}/v1/cache/abc123`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer test-token' },
        body: artifact('this body is longer than ten bytes'),
      });
      assert.equal(res.status, 413);
    });
  } finally {
    delete process.env.MAX_UPLOAD_BYTES;
  }
});

test('a request the client abandons is logged as a WARN about the closed connection', async t => {
  const logged: string[] = [];
  t.mock.method(console, 'log', (line: string) => logged.push(line));

  let uploadStarted!: () => void;
  const started = new Promise<void>(resolve => (uploadStarted = resolve));
  const store = fakeStore({
    putObject: () => {
      uploadStarted();
      return new Promise<void>(() => {}); // never settles: the client gives up first
    },
  });

  await withServer(store, async base => {
    const controller = new AbortController();
    const request = fetch(`${base}/v1/cache/abc123`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/octet-stream' },
      body: artifact('artifact-bytes'),
      signal: controller.signal,
    }).catch(() => {});

    await started;
    controller.abort();
    await request;
    await new Promise(resolve => setTimeout(resolve, 50));
  });

  assert.ok(
    logged.some(line =>
      /WARN PUT \/v1\/cache\/abc123 \d{3} \d+ms connection closed before the response was sent$/.test(line),
    ),
    `no abort warning in: ${logged.join(' | ')}`,
  );
});

test('DELETE removes an existing hash and returns 200', async () => {
  const deleted: string[] = [];
  const store = fakeStore({
    headObject: async () => true,
    deleteObject: async hash => {
      deleted.push(hash);
      return true;
    },
  });
  await withServer(store, async base => {
    const res = await fetch(`${base}/v1/cache/abc123`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer test-token' },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(deleted, ['abc123']);
  });
});

test('DELETE returns 404 when there is nothing to delete', async () => {
  const store = fakeStore({ headObject: async () => false });
  await withServer(store, async base => {
    const res = await fetch(`${base}/v1/cache/abc123`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer test-token' },
    });
    assert.equal(res.status, 404);
  });
});

test('DELETE rejects malformed hash with 400', async () => {
  await withServer(fakeStore(), async base => {
    const res = await fetch(`${base}/v1/cache/not.a.valid.hash`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer test-token' },
    });
    assert.equal(res.status, 400);
  });
});
