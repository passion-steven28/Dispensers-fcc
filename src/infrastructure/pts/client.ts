import type { Config } from '../../config.js';

type PtsSettings = Pick<Config, 'ptsBaseUrl'>;
export type DeliveryResult =
  | { status: 'delivered' }
  | { status: 'retryable' | 'rejected'; reason: string };
export type PtsClient = (body: string, signal: AbortSignal) => Promise<DeliveryResult>;
const uploadPaths = {
  UploadPumpTransaction: '/api/v1/transactions',
  UploadStatus: '/api/v1/pump_status',
} as const;
type UploadType = keyof typeof uploadPaths;

const receiverErrorCodes = new Set(['INVALID_REQUEST', 'INTERNAL_ERROR', 'UNAUTHORIZED', 'UNSUPPORTED_MEDIA_TYPE']);

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function uploadPacket(envelope: unknown, type: UploadType): Record<string, unknown> | undefined {
  if (!record(envelope) || envelope.Protocol !== 'jsonPTS' || !Array.isArray(envelope.Packets) || envelope.Packets.length !== 1) return;
  const packet = envelope.Packets[0];
  if (record(packet) && packet.Type === type) return packet;
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

async function readReply(response: Response): Promise<unknown> {
  if (!response.body) return;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 16384) return;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    return undefined;
  }
}

async function postPacket(body: string, config: PtsSettings, signal: AbortSignal, type: UploadType): Promise<DeliveryResult> {
  const request = uploadPacket(parseJson(body), type);
  if (typeof request?.Id !== 'number' || !Number.isInteger(request.Id) || request.Id < 1 || request.Id > 65535) {
    return { status: 'rejected', reason: 'Invalid stored PTS packet' };
  }
  const deadline = new AbortController();
  const expires = performance.now() + 5000;
  const timer = setTimeout(() => deadline.abort(), 5000);
  try {
    const response = await fetch(config.ptsBaseUrl.replace(/\/+$/, '') + uploadPaths[type], {
      method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json' },
      body, signal: AbortSignal.any([signal, deadline.signal]),
    });
    if (response.status !== 200) {
      const permanent = response.status >= 400 && response.status < 500 && ![408, 425, 429].includes(response.status);
      let reason = 'PTS HTTP ' + response.status;
      if (performance.now() < expires) {
        const details = await readReply(response).catch(() => undefined);
        const code = record(details) && record(details.error) ? details.error.code : undefined;
        if (typeof code === 'string' && receiverErrorCodes.has(code) && performance.now() < expires) reason += ' ' + code;
      }
      return { status: permanent ? 'rejected' : 'retryable', reason };
    }
    if (performance.now() >= expires) return { status: 'retryable', reason: 'PTS request timed out' };
    const reply = uploadPacket(await readReply(response), type);
    if (performance.now() >= expires) return { status: 'retryable', reason: 'PTS request timed out' };
    if (reply?.Id === request.Id && reply.Message === 'OK') return { status: 'delivered' };
    return { status: 'retryable', reason: 'Invalid PTS acknowledgment' };
  } catch {
    if (signal.aborted) return { status: 'retryable', reason: 'PTS request interrupted' };
    return { status: 'retryable', reason: deadline.signal.aborted ? 'PTS request timed out' : 'PTS connection failed' };
  } finally {
    clearTimeout(timer);
    // Release unread streams as well, including redirects and upstream error pages.
    deadline.abort();
  }
}

export function postTransaction(body: string, config: PtsSettings, signal: AbortSignal): Promise<DeliveryResult> {
  return postPacket(body, config, signal, 'UploadPumpTransaction');
}

export function createPtsClient(config: PtsSettings, type: UploadType = 'UploadPumpTransaction'): PtsClient {
  return (body, signal) => postPacket(body, config, signal, type);
}
