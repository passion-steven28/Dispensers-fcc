export interface SourceTransaction {
  address: string;
  originalId: string;
  normalizedId: string;
  dateTime: string;
  volume: string;
  price: string;
  amount: string;
  totalVolume: string;
  rawFrame: string;
}

export function normalizeTransactionId(id: string): string {
  return id.replace(/^0+(?=\d)/, '');
}

function decimalKey(text: string): string {
  const [mantissa, exponent = '0'] = text.split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  const digits = (whole + fraction).replace(/^0+/, '');
  if (!digits) return '0';
  const coefficient = digits.replace(/0+$/, '');
  const power = Number(exponent) - fraction.length + digits.length - coefficient.length;
  return coefficient + 'e' + power;
}

export function ptsNumber(text: string, field: string): number {
  if (!/^\d+(?:\.\d+)?$/.test(text)) throw new Error('Invalid decimal for ' + field);
  const number = Number(text);
  if (!Number.isFinite(number) || decimalKey(text) !== decimalKey(JSON.stringify(number))) {
    throw new Error(field + ' cannot be represented exactly in the PTS payload');
  }
  return number;
}
