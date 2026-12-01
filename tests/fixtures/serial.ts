import { EventEmitter } from 'node:events';
import { FrameDecoder, type Frame } from '../../src/infrastructure/serial/protocol.js';

export const config = {
  ptsId: 'FCC001',
  mappings: ['01', '02', '03'].map((address, index) => ({
    address, pump: index + 1, nozzle: 1, fuelGradeId: 1, fuelGradeName: 'CNG',
  })),
};
export const transactionData = 'TXN_ID=0001050;DATE=250215;TIME=113045;VOL=12.64;PRICE=321;AMT=4058;TOT_VOL=1538970.98;';

export function wire(address: string, command: string, data: string): Buffer {
  const body = Buffer.from([address, command, data].join('|'), 'ascii');
  const xor = body.reduce((sum, byte) => sum ^ byte, 0);
  return Buffer.from(':' + body.toString('ascii') + '|' + xor.toString(16).toUpperCase().padStart(2, '0') + '\r\n');
}

export type Callback = (err?: Error | null) => void;
export class TestPort extends EventEmitter {
  isOpen = false;
  readonly writes: Frame[] = [];
  constructor(readonly respond: (request: Frame, port: TestPort) => void) { super(); }
  open(cb: Callback) { this.isOpen = true; cb(); }
  close(cb: Callback) { this.isOpen = false; this.emit('close'); cb(); }
  write(bytes: Buffer, cb: Callback) {
    const [request] = new FrameDecoder().push(bytes);
    this.writes.push(request);
    this.respond(request, this);
    cb();
  }
  drain(cb: Callback) { cb(); }
  reply(address: string, command: string, data: string) { this.emit('data', wire(address, command, data)); }
}
