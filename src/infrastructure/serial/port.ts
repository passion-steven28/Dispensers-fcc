import type { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { SerialPort } from 'serialport';
import type { Config } from '../../config.js';
import type { FccLogger } from '../../logging.js';
import { encodeRequest, FrameDecoder, statusNames, type Frame, type RequestCommand } from './protocol.js';
import { wirePreview } from './wire-log.js';

export interface SerialExchange {
  exchange(address: string, command: RequestCommand, data: string, signal: AbortSignal): Promise<Frame>;
}

type Callback = (error?: Error | null) => void;
interface Transport extends EventEmitter {
  readonly isOpen: boolean;
  open(callback: Callback): void;
  write(bytes: Buffer, callback: Callback): unknown;
  drain(callback: Callback): void;
  close(callback: Callback): void;
}

interface BusOptions {
  createPort?: () => Transport;
  timeoutMs?: number;
  quietMs?: number;
  logger?: FccLogger;
}

type SerialConfig = Pick<Config, 'serialPort' | 'serialBaud' | 'serialAcceptLiteralCrlf'> & Partial<Pick<Config, 'mappings'>>;

function replyFor(frame: Frame, address: string, command: RequestCommand): Frame | Error | undefined {
  if (frame.address !== address) return;
  if (frame.command === 'ERROR') {
    const code = /^CODE=(\d{2})(?:;DESC=[^;]+)?;?$/.exec(frame.data);
    if (code) return new Error('Dispenser ' + address + ' returned error code ' + code[1] + ' for ' + command);
  }
  if (command === 'STATUS' && frame.command === 'STATUS' && /^(01|02|03)$/.test(frame.data)) return frame;
  if (command === 'GET_TXN' && frame.command === 'TXN' && frame.data) return frame;
  if (command === 'ACK_TXN' && frame.command === 'ACK_OK' && frame.data === '') return frame;
}

interface Handle {
  port: Transport;
  openState: 'opening' | 'open' | 'failed';
  closing: boolean;
  retired: boolean;
  released: Promise<void>;
  release: () => void;
}

export class SerialBus implements SerialExchange {
  private readonly createPort: () => Transport;
  private readonly timeoutMs: number;
  private readonly quietMs: number;
  private readonly logger?: FccLogger;
  private handle?: Handle;
  private stopped = false;
  private active?: AbortController;
  private receive?: (bytes: Buffer) => void;
  private nextIdleLogAt = 0;
  private quietUntil = 0;
  private nextOpenAt = 0;
  private backoffMs = 1000;

  constructor(private readonly config: SerialConfig, options: BusOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 1000;
    this.quietMs = options.quietMs ?? 100;
    this.logger = options.logger;
    this.createPort = options.createPort ?? (() => new SerialPort({
      path: config.serialPort, baudRate: config.serialBaud, autoOpen: false, lock: true,
      dataBits: 8, parity: 'none', stopBits: 1, rtscts: false, xon: false, xoff: false, xany: false,
    }));
  }

  get connected(): boolean { return !!this.handle && !this.handle.retired && this.handle.port.isOpen; }

  private release(handle: Handle) {
    if (this.handle === handle) this.handle = undefined;
    handle.release();
  }

  private retire(handle: Handle) {
    handle.retired = true;
    // A pending open must deliver its callback. A pending close must release the native handle.
    if (handle.openState === 'opening' || handle.closing || !handle.port.isOpen) return;
    handle.closing = true;
    const closed: Callback = error => {
      handle.closing = false;
      if (!error) this.release(handle);
      else if (this.handle === handle) this.reconnectLater();
    };
    try { handle.port.close(closed); }
    catch (error) { closed(error as Error); }
  }

  private reconnectLater(lostHandle?: Handle) {
    if (lostHandle?.openState === 'open' && !this.stopped) {
      this.logger?.warn({ event: 'serial_disconnected', port: this.config.serialPort }, 'Serial connection lost on ' + this.config.serialPort);
    }
    this.nextOpenAt = performance.now() + this.backoffMs;
    this.backoffMs = Math.min(30_000, this.backoffMs * 2);
  }

  private disconnected(handle: Handle, error: Error, nativeClosed = false) {
    if (this.handle !== handle) return;
    if (!handle.retired) {
      this.active?.abort(error);
      this.reconnectLater(handle);
    }
    if (nativeClosed && handle.openState !== 'opening') this.release(handle);
    else this.retire(handle);
  }

  private async connect(): Promise<Handle> {
    if (this.handle && this.connected) return this.handle;
    if (performance.now() < this.nextOpenAt) throw new Error('Serial port disconnected; waiting to reconnect');
    if (this.handle) {
      this.retire(this.handle);
      if (this.handle) throw new Error('Serial port still closing; waiting to reconnect');
    }
    let port: Transport;
    try { port = this.createPort(); }
    catch (error) { this.reconnectLater(); throw error; }
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    const handle: Handle = { port, released, release, openState: 'opening', closing: false, retired: false };
    this.handle = handle;
    port.on('close', () => this.disconnected(handle, new Error('Serial port disconnected'), true));
    port.on('end', () => this.disconnected(handle, new Error('Serial port ended')));
    port.on('error', (error: Error) => this.disconnected(handle, error));
    port.on('data', (bytes: Buffer) => {
      if (this.handle !== handle || handle.retired) return;
      if (this.receive) { this.receive(bytes); return; }
      const now = performance.now();
      if (this.quietUntil) this.quietUntil = now + this.quietMs;
      if (this.logger && now >= this.nextIdleLogAt && bytes.length) {
        this.nextIdleLogAt = now + 1000;
        const port = this.config.serialPort;
        const wire = wirePreview(bytes);
        this.logger.debug({ event: 'serial_ignored', direction: 'RX', port, bytes: bytes.length, wire, reason: 'no request pending' },
          'RX  ' + port + ' -> FCC | ignored: no request pending | ' + wire);
      }
    });
    await new Promise<void>((resolve, reject) => {
      const opened: Callback = error => {
        handle.openState = error ? 'failed' : 'open';
        if (error) {
          this.disconnected(handle, error, !port.isOpen);
          reject(error);
        } else if (handle.retired) {
          this.retire(handle);
          reject(new Error('Serial port open superseded'));
        } else {
          const { serialPort, serialBaud, serialAcceptLiteralCrlf } = this.config;
          this.logger?.info({ event: 'serial_opened', port: serialPort, baud: serialBaud },
            'Opened ' + serialPort + ' at ' + serialBaud + ' baud, 8E1' +
            (serialAcceptLiteralCrlf ? ' | accepting typed \\r\\n endings on incoming simulator frames' : ''));
          resolve();
        }
      };
      try { port.open(opened); }
      catch (error) { opened(error as Error); }
    });
    return handle;
  }

  async exchange(address: string, command: RequestCommand, data: string, signal: AbortSignal): Promise<Frame> {
    signal.throwIfAborted();
    if (this.stopped) throw new Error('Serial bus is closed');
    if (this.active) throw new Error('Serial exchange already in progress');
    const includesFinalPipe = (frameAddress: string) =>
      this.config.mappings?.find(mapping => mapping.address === frameAddress)?.checksumIncludesFinalPipe ?? false;
    const bytes = encodeRequest(address, command, data, includesFinalPipe(address));
    if (this.handle && !this.handle.retired && !this.connected) this.disconnected(this.handle, new Error('Serial port disconnected'));
    if (this.nextOpenAt && command !== 'STATUS') throw new Error('Read fresh STATUS after serial reconnect');
    const controller = new AbortController();
    this.active = controller;
    const operation = AbortSignal.any([controller.signal, signal]);
    const portName = this.config.serialPort;
    const requestText = bytes.toString('ascii');
    const context = { port: portName, address, command };
    let beganWrite = false;
    let drained = false;
    let receivedBytes = 0;
    let reply: Frame | Error | undefined;
    let ignored = 0;
    let lastIssue: string | undefined;
    const ignore = (reason: string, raw: Buffer | string, frameAddress?: string) => {
      lastIssue = reason;
      // Bus noise can contain thousands of malformed or unrelated frames per poll.
      if (++ignored > 3 || !this.logger) return;
      const wire = wirePreview(raw);
      this.logger.debug({ port: portName, waitingForAddress: address, command, frameAddress,
        event: 'serial_ignored', direction: 'RX', reason, wire, bytes: raw.length },
        'RX  ' + portName + ' -> FCC | ignored while waiting for pump ' + address + ' ' + command + ': ' + reason + ' | ' + wire);
    };
    const decoder = new FrameDecoder(
      ignore, raw => ignore('data outside a dispenser frame', raw), this.config.serialAcceptLiteralCrlf, includesFinalPipe,
    );
    const deadline = performance.now() + this.timeoutMs;
    const expire = () => {
      if (operation.aborted) return;
      decoder.discardPartial();
      let reason: string;
      if (!beganWrite) reason = 'request was not written';
      else if (!drained) reason = 'serial write/drain did not finish' + (reply ? '; reply received' : '');
      else if (!receivedBytes) reason = 'no bytes received';
      else reason = 'no matching reply; ' + receivedBytes + ' bytes received' + (lastIssue ? '; ' + lastIssue : '');
      this.logger?.debug({ ...context, event: 'serial_timeout', receivedBytes, reason, timeoutMs: this.timeoutMs },
        'TIMEOUT  pump ' + address + ' on ' + portName + ' | ' + command + ' | ' + reason + ' within ' + this.timeoutMs + ' ms');
      controller.abort(new Error(address + ' ' + command + ' deadline exceeded (' + reason + ')'));
    };
    const timer = setTimeout(expire, this.timeoutMs);
    const isCurrent = () => {
      if (operation.aborted || this.active !== controller) return false;
      if (performance.now() < deadline) return true;
      expire();
      return false;
    };
    let rejectAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      rejectAbort = () => reject(operation.reason);
      operation.addEventListener('abort', rejectAbort, { once: true });
    });
    let writing = false;
    let ready = false;
    const transact = async () => {
      const handle = await this.connect();
      if (!isCurrent()) throw operation.reason;
      ready = true;
      while (this.quietUntil > performance.now()) {
        await delay(Math.ceil(this.quietUntil - performance.now()), undefined, { signal: operation });
        if (!isCurrent()) throw operation.reason;
      }
      const { port } = handle;
      if (!port.isOpen) {
        const error = new Error('Serial port disconnected before write');
        this.disconnected(handle, error);
        throw error;
      }
      this.quietUntil = 0;
      return new Promise<Frame>((resolve, reject) => {
        const complete = () => {
          if (!reply || !drained) return;
          if (reply instanceof Error) reject(reply);
          else resolve(reply);
        };
        const receiveFrame = (frame: Frame) => {
          if (!isCurrent()) return;
          const match = replyFor(frame, address, command);
          if (reply || !match) {
            let reason: string;
            if (frame.raw === requestText) reason = 'echo of FCC request';
            else if (frame.address !== address) reason = 'frame addressed to pump ' + frame.address;
            else reason = reply ? 'additional frame after reply' : 'unexpected reply for ' + command;
            ignore(reason, frame.raw, frame.address);
            return;
          }
          reply = match;
          if (this.logger) {
            const wire = wirePreview(frame.raw);
            const status = frame.command === 'STATUS' ? frame.data as keyof typeof statusNames : undefined;
            let meaning = frame.command;
            if (status) meaning += ': ' + statusNames[status];
            else if (frame.command === 'TXN') meaning += ': completed transaction details';
            else if (frame.command === 'ACK_OK') meaning += ': transaction acknowledgment confirmed';
            else if (reply instanceof Error) meaning += ': ' + reply.message;
            this.logger.debug({ ...context, event: 'serial_reply', direction: 'RX', reply: frame.command, status, bytes: frame.raw.length, wire },
              'RX  pump ' + address + ' -> FCC on ' + portName + ' | ' + meaning + ' | ' + wire);
          }
          complete();
        };
        this.receive = chunk => {
          if (!isCurrent()) return;
          receivedBytes += chunk.length;
          decoder.read(chunk, receiveFrame);
        };
        if (!isCurrent()) return;
        writing = true;
        beganWrite = true;
        if (this.logger) {
          const wire = wirePreview(requestText);
          const action = { STATUS: 'STATUS', GET_TXN: 'GET_TXN: read completed transaction', ACK_TXN: 'ACK_TXN: acknowledge transaction' }[command];
          this.logger.debug({ ...context, event: 'serial_request', direction: 'TX', bytes: bytes.length, wire },
            'TX  FCC -> pump ' + address + ' on ' + portName + ' | ' + action + ' | ' + wire);
        }
        port.write(bytes, error => {
          if (!isCurrent()) return;
          if (error) { this.disconnected(handle, error); return; }
          port.drain(error => {
            if (!isCurrent()) return;
            if (error) { this.disconnected(handle, error); return; }
            writing = false;
            drained = true;
            complete();
          });
        });
      });
    };
    try {
      const frame = await Promise.race([transact(), aborted]);
      if (!isCurrent()) throw operation.reason;
      if (this.connected) {
        this.nextOpenAt = 0;
        this.backoffMs = 1000;
      }
      return frame;
    } catch (error) {
      if (operation.aborted || writing) this.quietUntil = performance.now() + this.quietMs;
      // A native write/drain that timed out must never overlap a new request.
      if (this.handle && !this.handle.retired && (writing || !ready || !this.connected)) {
        this.reconnectLater(signal.aborted ? undefined : this.handle);
        this.retire(this.handle);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      operation.removeEventListener('abort', rejectAbort);
      this.receive = undefined;
      this.active = undefined;
    }
  }

  async close(): Promise<void> {
    this.stopped = true;
    this.active?.abort(new Error('Serial bus closed'));
    const handle = this.handle;
    if (!handle) return;
    this.retire(handle);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Serial close deadline exceeded')), 1000);
    });
    try { await Promise.race([handle.released, timeout]); }
    finally { clearTimeout(timer); }
  }
}
