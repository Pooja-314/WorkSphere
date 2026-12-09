import crypto from 'node:crypto';
import type { AppEnv } from '../config/env.js';
import { NotFoundError, ServiceUnavailableError } from './errors.js';

export interface PutObjectInput {
  key: string;
  body: Buffer;
  contentType: string;
}

export interface StoredObject {
  body: Buffer;
  contentType: string | null;
  contentLength: number;
}

export interface ListedObject {
  key: string;
  lastModified: Date;
}

export interface ObjectStorage {
  ensureBucketExists(): Promise<void>;
  putObject(input: PutObjectInput): Promise<void>;
  getObject(key: string): Promise<StoredObject>;
  headObject(key: string): Promise<boolean>;
  deleteObject(key: string): Promise<void>;
  listObjects(prefix: string): Promise<ListedObject[]>;
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function encodeS3Component(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeS3Path(pathStr: string): string {
  return pathStr.split('/').map(encodeS3Component).join('/');
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

export interface MinioStorageConfig {
  endpoint: string;
  region: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  timeoutMs?: number;
}

/**
 * Zero-dependency S3-compatible client using AWS Signature Version 4
 * (`AWS4-HMAC-SHA256`) with path-style addressing for local MinIO.
 */
export class MinioObjectStorage implements ObjectStorage {
  private readonly endpointUrl: URL;
  private readonly region: string;
  private readonly bucket: string;
  private readonly accessKey: string;
  private readonly secretKey: string;
  private readonly timeoutMs: number;
  private bucketReady = false;

  constructor(config: MinioStorageConfig) {
    this.endpointUrl = new URL(config.endpoint);
    this.region = config.region;
    this.bucket = config.bucket;
    this.accessKey = config.accessKey;
    this.secretKey = config.secretKey;
    this.timeoutMs = config.timeoutMs ?? 15_000;
  }

  private async signedRequest(params: {
    method: 'GET' | 'PUT' | 'HEAD' | 'DELETE';
    objectKey?: string;
    query?: Record<string, string>;
    body?: Buffer;
    contentType?: string;
  }): Promise<Response> {
    if (!this.accessKey || !this.secretKey) {
      throw new ServiceUnavailableError('Object storage credentials are not configured');
    }

    const bodyBuf = params.body ?? Buffer.alloc(0);
    const payloadHash = sha256Hex(bodyBuf);
    const { amzDate, dateStamp } = formatAmzDate(new Date());

    const rawPath = params.objectKey ? `/${this.bucket}/${params.objectKey}` : `/${this.bucket}`;
    const canonicalUri = encodeS3Path(rawPath);

    const queryEntries = Object.entries(params.query ?? {}).sort(([a], [b]) => a.localeCompare(b));
    const canonicalQueryString = queryEntries
      .map(([k, v]) => `${encodeS3Component(k)}=${encodeS3Component(v)}`)
      .join('&');

    const hostHeader = this.endpointUrl.host;
    const headersToSign: Record<string, string> = {
      host: hostHeader,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    };
    if (params.contentType) {
      headersToSign['content-type'] = params.contentType;
    }

    const sortedHeaderNames = Object.keys(headersToSign).sort();
    const canonicalHeaders = sortedHeaderNames
      .map((name) => `${name}:${headersToSign[name]!.trim()}\n`)
      .join('');
    const signedHeaders = sortedHeaderNames.join(';');

    const canonicalRequest = [
      params.method,
      canonicalUri,
      canonicalQueryString,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const credentialScope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join('\n');

    const kDate = hmacSha256(`AWS4${this.secretKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, this.region);
    const kService = hmacSha256(kRegion, 's3');
    const kSigning = hmacSha256(kService, 'aws4_request');
    const signature = crypto
      .createHmac('sha256', kSigning)
      .update(stringToSign, 'utf8')
      .digest('hex');

    const authorization = `AWS4-HMAC-SHA256 Credential=${this.accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const requestUrl = `${this.endpointUrl.origin}${canonicalUri}${canonicalQueryString ? `?${canonicalQueryString}` : ''}`;

    const fetchHeaders: Record<string, string> = {
      Authorization: authorization,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    };
    if (params.contentType) {
      fetchHeaders['Content-Type'] = params.contentType;
    }

    try {
      return await fetch(requestUrl, {
        method: params.method,
        headers: fetchHeaders,
        body: params.method === 'PUT' ? new Uint8Array(bodyBuf) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new ServiceUnavailableError('Object storage is temporarily unavailable');
    }
  }

  public async ensureBucketExists(): Promise<void> {
    if (this.bucketReady) {
      return;
    }
    const headRes = await this.signedRequest({ method: 'HEAD' });
    if (headRes.status === 200) {
      this.bucketReady = true;
      return;
    }
    if (headRes.status === 404) {
      const createRes = await this.signedRequest({ method: 'PUT' });
      if (createRes.status === 200 || createRes.status === 204 || createRes.status === 409) {
        this.bucketReady = true;
        return;
      }
      throw new ServiceUnavailableError('Failed to initialize object storage bucket');
    }
    throw new ServiceUnavailableError('Failed to verify object storage bucket');
  }

  public async putObject(input: PutObjectInput): Promise<void> {
    await this.ensureBucketExists();
    const res = await this.signedRequest({
      method: 'PUT',
      objectKey: input.key,
      body: input.body,
      contentType: input.contentType,
    });
    if (!res.ok) {
      throw new ServiceUnavailableError('Failed to store attachment in object storage');
    }
  }

  public async getObject(key: string): Promise<StoredObject> {
    const res = await this.signedRequest({
      method: 'GET',
      objectKey: key,
    });
    if (res.status === 404) {
      throw new NotFoundError('Attachment object not found', 'ATTACHMENT_OBJECT_NOT_FOUND');
    }
    if (!res.ok) {
      throw new ServiceUnavailableError('Failed to retrieve attachment from object storage');
    }
    const arrayBuffer = await res.arrayBuffer();
    const body = Buffer.from(arrayBuffer);
    return {
      body,
      contentType: res.headers.get('content-type'),
      contentLength: body.length,
    };
  }

  public async headObject(key: string): Promise<boolean> {
    const res = await this.signedRequest({
      method: 'HEAD',
      objectKey: key,
    });
    return res.status === 200;
  }

  public async deleteObject(key: string): Promise<void> {
    const res = await this.signedRequest({
      method: 'DELETE',
      objectKey: key,
    });
    if (res.status === 204 || res.status === 200 || res.status === 404) {
      return;
    }
    throw new ServiceUnavailableError('Failed to delete attachment from object storage');
  }

  public async listObjects(prefix: string): Promise<ListedObject[]> {
    await this.ensureBucketExists();
    const results: ListedObject[] = [];
    let continuationToken: string | undefined;

    for (let page = 0; page < 20; page++) {
      const query: Record<string, string> = {
        'list-type': '2',
        prefix,
      };
      if (continuationToken) {
        query['continuation-token'] = continuationToken;
      }

      const res = await this.signedRequest({ method: 'GET', query });
      if (!res.ok) {
        throw new ServiceUnavailableError('Failed to list objects in storage');
      }

      const xml = await res.text();
      const contentsRegex = /<Contents>([\s\S]*?)<\/Contents>/g;
      let match: RegExpExecArray | null;
      while ((match = contentsRegex.exec(xml)) !== null) {
        const block = match[1] ?? '';
        const keyMatch = /<Key>([\s\S]*?)<\/Key>/.exec(block);
        const modMatch = /<LastModified>([\s\S]*?)<\/LastModified>/.exec(block);
        if (keyMatch?.[1]) {
          const parsedDate = modMatch?.[1] ? new Date(modMatch[1]) : new Date();
          results.push({
            key: keyMatch[1],
            // Fail-safe: invalid/missing LastModified defaults to now so orphan cleanup never deletes blindly
            lastModified: Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate,
          });
        }
      }

      const truncatedMatch = /<IsTruncated>true<\/IsTruncated>/.exec(xml);
      const nextTokenMatch = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml);
      if (truncatedMatch && nextTokenMatch?.[1]) {
        continuationToken = nextTokenMatch[1];
      } else {
        break;
      }
    }

    return results;
  }
}

/**
 * Deterministic in-memory ObjectStorage implementation for isolated unit tests
 * and failure-injection tests.
 */
export class MemoryObjectStorage implements ObjectStorage {
  public readonly objects = new Map<
    string,
    { body: Buffer; contentType: string; lastModified: Date }
  >();
  public failNextPut = false;
  public failNextDelete = false;

  public async ensureBucketExists(): Promise<void> {
    return;
  }

  public async putObject(input: PutObjectInput): Promise<void> {
    if (this.failNextPut) {
      this.failNextPut = false;
      throw new ServiceUnavailableError('Simulated storage upload failure');
    }
    this.objects.set(input.key, {
      body: Buffer.from(input.body),
      contentType: input.contentType,
      lastModified: new Date(),
    });
  }

  public async getObject(key: string): Promise<StoredObject> {
    const entry = this.objects.get(key);
    if (!entry) {
      throw new NotFoundError('Attachment object not found', 'ATTACHMENT_OBJECT_NOT_FOUND');
    }
    return {
      body: Buffer.from(entry.body),
      contentType: entry.contentType,
      contentLength: entry.body.length,
    };
  }

  public async headObject(key: string): Promise<boolean> {
    return this.objects.has(key);
  }

  public async deleteObject(key: string): Promise<void> {
    if (this.failNextDelete) {
      this.failNextDelete = false;
      throw new ServiceUnavailableError('Simulated storage delete failure');
    }
    this.objects.delete(key);
  }

  public async listObjects(prefix: string): Promise<ListedObject[]> {
    const results: ListedObject[] = [];
    for (const [key, entry] of this.objects.entries()) {
      if (key.startsWith(prefix)) {
        results.push({ key, lastModified: entry.lastModified });
      }
    }
    return results;
  }
}

export function createObjectStorage(env: AppEnv): ObjectStorage {
  return new MinioObjectStorage({
    endpoint: env.STORAGE_ENDPOINT,
    region: env.STORAGE_REGION,
    bucket: env.STORAGE_BUCKET,
    accessKey: env.STORAGE_ACCESS_KEY,
    secretKey: env.STORAGE_SECRET_KEY,
  });
}
