import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { MAX_ENVELOPE_BYTES } from './sales/pts-payload.js';

export interface PumpMapping {
  address: string;
  pump: number;
  nozzle: number;
  fuelGradeId: number;
  fuelGradeName: string;
  checksumIncludesFinalPipe?: boolean;
}

export interface Config {
  mappings: PumpMapping[];
  serialPort: string;
  serialBaud: number;
  serialAcceptLiteralCrlf?: boolean;
  stationTimezone: string;
  ptsId: string;
  ptsBaseUrl: string;
  sqlitePath: string;
  httpHost: string;
  httpPort: number;
}

function integer(value: unknown, name: string, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(name + ' must be an integer from 1 to ' + max);
  }
  return value;
}

function readStation(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error('Cannot read STATION_CONFIG as JSON');
  }
}

function validateMappings(mappings: unknown): PumpMapping[] {
  if (!Array.isArray(mappings) || mappings.length < 2) {
    throw new Error('STATION_CONFIG requires exactly three mappings');
  }
  const addresses = new Set<string>();
  const pumps = new Set<number>();
  return mappings.map((row: unknown) => {
    if (!row || typeof row !== 'object') throw new Error('Invalid station mapping');
    const data = row as Record<string, unknown>;
    const address = data.address;
    if (typeof address !== 'string' || !/^\d{2}$/.test(address) || address === '00') {
      throw new Error('Mapping address must be 01 through 99');
    }
    const pump = integer(data.pump, 'pump', 100);
    if (addresses.has(address) || pumps.has(pump)) throw new Error('Duplicate station address or pump');
    addresses.add(address);
    pumps.add(pump);
    const fuelGradeName = data.fuelGradeName;
    if (typeof fuelGradeName !== 'string' || !fuelGradeName.trim()) throw new Error('Mapping requires a fuelGradeName');
    // Reserve 1 KiB for the envelope, fixed-width identifiers and four JSON numbers.
    if (Buffer.byteLength(JSON.stringify(fuelGradeName)) > MAX_ENVELOPE_BYTES - 1024) {
      throw new Error('Mapping fuelGradeName exceeds 255 KiB as a JSON string');
    }
    const { checksumIncludesFinalPipe } = data;
    if (checksumIncludesFinalPipe !== undefined && typeof checksumIncludesFinalPipe !== 'boolean') {
      throw new Error('Mapping checksumIncludesFinalPipe must be a boolean');
    }
    const mapping: PumpMapping = {
      address, pump, nozzle: integer(data.nozzle, 'nozzle', 6),
      fuelGradeId: integer(data.fuelGradeId, 'fuelGradeId', Number.MAX_SAFE_INTEGER), fuelGradeName,
    };
    if (checksumIncludesFinalPipe !== undefined) mapping.checksumIncludesFinalPipe = checksumIncludesFinalPipe;
    return mapping;
  });
}

function setting(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw new Error(name + ' is required');
  return value;
}

export function validateConfig(config: Config): Config {
  const ptsId = setting(config.ptsId, 'PTS_ID');
  if (!/^[0-9a-fA-F]{1,24}$/.test(ptsId)) throw new Error('PTS_ID must contain 1 to 24 hexadecimal digits');
  const stationTimezone = setting(config.stationTimezone, 'STATION_TIMEZONE');
  try {
    new Intl.DateTimeFormat('en', { timeZone: stationTimezone });
  } catch {
    throw new Error('Invalid STATION_TIMEZONE');
  }
  let receiver: URL;
  try {
    receiver = new URL(setting(config.ptsBaseUrl, 'PTS_BASE_URL'));
  } catch {
    throw new Error('Invalid PTS_BASE_URL');
  }
  if (!['http:', 'https:'].includes(receiver.protocol) || receiver.username || receiver.password || receiver.search || receiver.hash) {
    throw new Error('PTS_BASE_URL requires an HTTP(S) URL without credentials, query or fragment');
  }
  const httpHost = setting(config.httpHost, 'HTTP_HOST');
  if (!isIP(httpHost) && !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.?$/i.test(httpHost)) {
    throw new Error('Invalid HTTP_HOST');
  }
  const sqlitePath = setting(config.sqlitePath, 'SQLITE_PATH');
  if (sqlitePath === ':memory:' || sqlitePath.startsWith('file:')) throw new Error('SQLITE_PATH requires a persistent filesystem path');
  if (config.serialAcceptLiteralCrlf !== undefined && typeof config.serialAcceptLiteralCrlf !== 'boolean') {
    throw new Error('SERIAL_ACCEPT_LITERAL_CRLF must be true or false');
  }
  return {
    mappings: validateMappings(config.mappings),
    serialPort: setting(config.serialPort, 'SERIAL_PORT'), serialBaud: integer(config.serialBaud, 'SERIAL_BAUD', 0xffffffff),
    serialAcceptLiteralCrlf: config.serialAcceptLiteralCrlf ?? false,
    stationTimezone, ptsId: ptsId.toUpperCase(), ptsBaseUrl: receiver.href.replace(/\/$/, ''),
    sqlitePath, httpHost,
    httpPort: integer(config.httpPort, 'HTTP_PORT', 65535),
  };
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  function numeric(value: string, name: string): number {
    if (!/^\d+$/.test(value)) throw new Error('Invalid ' + name);
    return Number(value);
  }
  const station = readStation(setting(env.STATION_CONFIG, 'STATION_CONFIG'));
  const mappings = station && typeof station === 'object' && 'mappings' in station ? station.mappings : undefined;
  const acceptLiteralCrlf = env.SERIAL_ACCEPT_LITERAL_CRLF ?? 'false';
  if (acceptLiteralCrlf !== 'true' && acceptLiteralCrlf !== 'false') {
    throw new Error('SERIAL_ACCEPT_LITERAL_CRLF must be true or false');
  }
  return validateConfig({
    mappings: Array.isArray(mappings) ? mappings : [],
    serialPort: env.SERIAL_PORT ?? '', serialBaud: numeric(env.SERIAL_BAUD ?? '19200', 'SERIAL_BAUD'),
    serialAcceptLiteralCrlf: acceptLiteralCrlf === 'true',
    stationTimezone: env.STATION_TIMEZONE ?? 'Africa/Dar_es_Salaam',
    ptsId: env.PTS_ID ?? '', ptsBaseUrl: env.PTS_BASE_URL ?? '',
    sqlitePath: env.SQLITE_PATH ?? './fcc.sqlite', httpHost: env.HTTP_HOST ?? '127.0.0.1',
    httpPort: numeric(env.HTTP_PORT ?? '7080', 'HTTP_PORT'),
  });
}
