const MAX_FRAME_BYTES = 4096;
const START = 0x3a;
const CR = 0x0d;
const LF = 0x0a;
const PIPE = 0x7c;
const typedCRLF = Buffer.from('\\r\\n', 'ascii');
const framePattern = /^:(\d{2})\|([A-Z][A-Z_]*)\|([^|]*)\|([A-F0-9]{2})$/;

export type RequestCommand = 'STATUS' | 'GET_TXN' | 'ACK_TXN';
export const statusNames = { '01': 'idle', '02': 'fueling', '03': 'transaction ready' } as const;

export interface Frame {
  address: string;
  command: string;
  data: string;
  raw: string;
}

function checksum(body: Uint8Array, includesFinalPipe: boolean): string {
  let xor = 0;
  for (const byte of body) xor ^= byte;
  if (includesFinalPipe) xor ^= PIPE;
  return xor.toString(16).toUpperCase().padStart(2, '0');
}

export function encodeRequest(address: string, command: RequestCommand, data = '', includesFinalPipe = false): Buffer {
  if (!/^\d{2}$/.test(address) || address === '00') {
    throw new Error('Dispenser address must be 01 through 99');
  }
  switch (command) {
    case 'STATUS':
    case 'GET_TXN':
      if (data !== '') throw new Error(command + ' requires empty data');
      break;
    case 'ACK_TXN':
      if (!/^TXN_ID=\d+$/.test(data)) throw new Error('ACK_TXN requires TXN_ID=<digits>');
      break;
    default:
      throw new Error('Unsupported FCC request command');
  }
  const body = address + '|' + command + '|' + data;
  if (body.length + 6 > MAX_FRAME_BYTES) throw new Error('Request exceeds maximum frame length');
  const check = checksum(Buffer.from(body, 'ascii'), includesFinalPipe);
  return Buffer.from(':' + body + '|' + check + '\r\n', 'ascii');
}

export class FrameDecoder {
  private readonly buffer = Buffer.alloc(MAX_FRAME_BYTES);
  private length = 0;
  private separators = 0;

  constructor(
    private readonly onDiscard?: (reason: string, bytes: Buffer) => void,
    private readonly onUnframed?: (bytes: Buffer) => void,
    private readonly acceptLiteralCrlf = false,
    private readonly includesFinalPipe?: (address: string) => boolean,
  ) {}

  private get partialFrame(): Buffer {
    return this.buffer.subarray(0, this.length);
  }

  reset(): void {
    this.length = 0;
    this.separators = 0;
  }

  private discard(reason: string): void {
    this.onDiscard?.(reason, this.partialFrame);
    this.reset();
  }

  discardPartial(reason = 'incomplete dispenser frame'): void {
    if (!this.length) return;
    if (this.partialFrame.subarray(-typedCRLF.length).equals(typedCRLF)) {
      const fields = framePattern.exec(this.buffer.toString('ascii', 0, this.length - typedCRLF.length));
      if (fields) {
        reason = 'literal line ending (5C 72 5C 6E), send CR LF bytes (0D 0A)';
        const mismatch = this.checksumMismatch(fields[1], fields[4], typedCRLF.length);
        if (mismatch) reason += '. ' + mismatch;
      }
    }
    this.discard(reason);
  }

  push(chunk: Buffer): Frame[] {
    const frames: Frame[] = [];
    this.read(chunk, frame => frames.push(frame));
    return frames;
  }

  read(chunk: Buffer, onFrame: (frame: Frame) => void): void {
    for (let index = 0; index < chunk.length; index++) {
      const byte = chunk[index];
      if (byte === START) {
        this.discardPartial('Unexpected start of frame');
        this.buffer[this.length++] = byte;
        continue;
      }
      if (!this.length) {
        const nextStart = chunk.indexOf(START, index + 1);
        const end = nextStart === -1 ? chunk.length : nextStart;
        this.onUnframed?.(chunk.subarray(index, end));
        index = end - 1;
        continue;
      }
      if (this.length === MAX_FRAME_BYTES) {
        this.discard('Frame exceeds maximum length');
        continue;
      }
      const followsCR = this.buffer[this.length - 1] === CR;
      if ((byte === LF) !== followsCR) {
        this.discard('Invalid frame terminator');
        continue;
      }
      if (byte !== CR && byte !== LF && (byte < 0x20 || byte > 0x7e)) {
        this.discard('Invalid byte in ASCII frame');
        continue;
      }
      this.buffer[this.length++] = byte;
      if (byte === PIPE) this.separators++;
      // Printable escapes inside the data field belong to the payload. Only
      // recognize a simulator's typed terminator after the checksum separator.
      const literalEnd = this.acceptLiteralCrlf && this.separators >= 3 &&
        byte === 0x6e && this.partialFrame.subarray(-typedCRLF.length).equals(typedCRLF);
      if (byte !== LF && !literalEnd) continue;
      const frame = this.finish(literalEnd ? typedCRLF.length : 2);
      if (frame) onFrame(frame);
    }
  }

  private finish(endingBytes: number): Frame | undefined {
    const raw = this.buffer.toString('ascii', 0, this.length);
    const content = raw.slice(0, -endingBytes);
    const fields = framePattern.exec(content);
    if (!fields || fields[1] === '00') {
      this.discard(content.endsWith('|CHK') ? 'Missing checksum (received CHK placeholder)' : 'Malformed dispenser frame');
      return;
    }
    const mismatch = this.checksumMismatch(fields[1], fields[4], endingBytes);
    if (mismatch) {
      this.discard(mismatch);
      return;
    }
    this.reset();
    return { address: fields[1], command: fields[2], data: fields[3], raw };
  }

  private checksumMismatch(address: string, received: string, endingBytes: number): string | undefined {
    // Page 4 defines the checksum body between the colon and the final |XX.
    const body = this.buffer.subarray(1, this.length - endingBytes - 3);
    const expected = checksum(body, this.includesFinalPipe?.(address) ?? false);
    if (received !== expected) return 'Frame checksum mismatch (received ' + received + ', expected ' + expected + ')';
  }
}
