const MAX_PREVIEW = 256;
const transactionField = /^(?:(?:TXN_ID|DATE|TIME)=\d{1,32}|(?:VOL|PRICE|AMT|TOT_VOL)=\d{1,32}(?:\.\d{1,16})?)$/;
const packet = /^:(\d{2})\|(STATUS|GET_TXN|ACK_TXN|ACK_OK|ERROR|TXN)\|([^|\r\n]*)\|([A-F0-9]{2})(\r\n|\\r\\n)$/;

function safeData(command: string, data: string): string {
  if (!data) return '';
  if (command === 'STATUS' && /^\d{2}$/.test(data)) return data;
  if (command === 'ACK_TXN' && /^TXN_ID=\d+$/.test(data)) return data;
  if (command === 'TXN' || command === 'ERROR') {
    const allowed = command === 'TXN' ? transactionField : /^CODE=\d{2}$/;
    return data.split(';').map(value => !value || allowed.test(value) ? value : '[redacted]').join(';');
  }
  return '[redacted]';
}

function visible(text: string): string {
  const escaped = text.replaceAll('\\', '\\\\').replaceAll('\r', '\\r').replaceAll('\n', '\\n');
  return escaped.length <= MAX_PREVIEW ? escaped : escaped.slice(0, MAX_PREVIEW) + '… [truncated]';
}

// Never put arbitrary serial text, private receipt extensions or XML attributes in a log.
export function wirePreview(input: Buffer | string): string {
  const text = typeof input === 'string' ? input : input.toString('latin1', 0, 4096);
  const frame = packet.exec(text);
  if (frame) return visible(':' + frame[1] + '|' + frame[2] + '|' + safeData(frame[2], frame[3]) + '|' + frame[4] + frame[5]);
  if (/^:\d{2}\|STATUS\|\d{0,2}(?:\|[A-F0-9]{0,2}\r?)?$/.test(text)) return visible(text);
  if (/^hello(?:\r\n)?$/i.test(text)) return visible(text);
  if (/<(?:\?xml\b|Service(?:Request|Response)\b)/i.test(text)) return '[XML data, contents omitted]';
  if (/[^\x20-\x7e\r\n\t]/.test(text)) return '[binary data, contents omitted]';
  return '[unrecognized text, contents omitted]';
}
