import {
  S3Client,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  HeadBucketCommand,
} from '@aws-sdk/client-s3';
import { log, describeError } from './logger.ts';

const client = new S3Client({
  region: process.env.NXCACHE_S3_REGION,
  endpoint: process.env.NXCACHE_S3_ENDPOINT || undefined,
  forcePathStyle: process.env.NXCACHE_S3_FORCE_PATH_STYLE !== 'false',
  // Without this the SDK prints its own warnings (e.g. "non-retryable streaming request")
  // straight to the console, in a different format and without a timestamp.
  logger: {
    debug: () => {},
    info: () => {},
    warn: (...args: unknown[]) => log('WARN', `S3 SDK: ${args.map(String).join(' ')}`),
    error: (...args: unknown[]) => log('ERROR', `S3 SDK: ${args.map(String).join(' ')}`),
  },
  credentials: {
    accessKeyId: process.env.NXCACHE_S3_ACCESS_KEY_ID!,
    secretAccessKey: process.env.NXCACHE_S3_SECRET_ACCESS_KEY!,
  },
});

const BUCKET = process.env.NXCACHE_S3_BUCKET!;

export async function checkBucketAccess(): Promise<boolean> {
  try {
    await client.send(new HeadBucketCommand({ Bucket: BUCKET }));
    return true;
  } catch (err: unknown) {
    log('ERROR', `S3 bucket ${BUCKET} is unreachable: ${describeError(err)}`);
    return false;
  }
}

export async function headObject(hash: string): Promise<boolean> {
  try {
    await client.send(new HeadObjectCommand({ Bucket: BUCKET, Key: hash }));
    return true;
  } catch (err: any) {
    if (err.$metadata?.httpStatusCode === 404) return false;
    throw err;
  }
}

export async function getObject(hash: string): Promise<Buffer> {
  const result = await client.send(new GetObjectCommand({ Bucket: BUCKET, Key: hash }));
  return Buffer.from(await result.Body!.transformToByteArray());
}

export async function putObject(hash: string, body: Buffer): Promise<void> {
  await client.send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: hash,
      Body: body,
      ContentType: 'application/octet-stream',
    }),
  );
}

// S3's DeleteObject answers 204 even for a missing key, so callers that need
// 404 semantics check headObject first.
export async function deleteObject(hash: string): Promise<void> {
  await client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: hash }));
}
