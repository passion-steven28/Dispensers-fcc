import { normalizeTransactionId, ptsNumber, type SourceTransaction } from '../../domain/transaction.js';
import type { Frame } from './protocol.js';

function localDateTime(date: string, time: string): string {
  if (!/^\d{6}$/.test(date)) throw new Error('Invalid DATE');
  const year = Number('20' + date.slice(0, 2));
  const month = date.slice(2, 4);
  const day = date.slice(4);
  const calendar = new Date(Date.UTC(year, Number(month) - 1, Number(day)));
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() + 1 !== Number(month) || calendar.getUTCDate() !== Number(day)) {
    throw new Error('Invalid calendar DATE');
  }
  if (!/^([01]\d|2[0-3])([0-5]\d)([0-5]\d)$/.test(time)) throw new Error('Invalid TIME');
  return year + '-' + month + '-' + day + 'T' + time.slice(0, 2) + ':' + time.slice(2, 4) + ':' + time.slice(4);
}

export function parseTransaction(frame: Frame): SourceTransaction {
  if (frame.command !== 'TXN') throw new Error('Expected a TXN frame');
  const fields = new Map<string, string>();
  for (const pair of frame.data.replace(/;$/, '').split(';')) {
    const match = /^([A-Z][A-Z_0-9]*)=([^=;]*)$/.exec(pair);
    if (!match) throw new Error('Malformed TXN field');
    if (fields.has(match[1])) throw new Error('Duplicate TXN field ' + match[1]);
    fields.set(match[1], match[2]);
  }
  function required(key: string): string {
    const value = fields.get(key);
    if (value === undefined) throw new Error('Missing TXN field ' + key);
    return value;
  }
  function measurement(key: string): string {
    const text = required(key);
    ptsNumber(text, key);
    return text;
  }
  const originalId = required('TXN_ID');
  if (!/^\d+$/.test(originalId)) throw new Error('Invalid TXN_ID');
  return {
    address: frame.address,
    originalId,
    normalizedId: normalizeTransactionId(originalId),
    dateTime: localDateTime(required('DATE'), required('TIME')),
    volume: measurement('VOL'),
    price: measurement('PRICE'),
    amount: measurement('AMT'),
    totalVolume: measurement('TOT_VOL'),
    rawFrame: frame.raw,
  };
}
