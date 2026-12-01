import { once } from 'node:events';
import { resolve } from 'node:path';
import { pino, type DestinationStream, type Logger } from 'pino';
import { prettyFactory } from 'pino-pretty';
import buildRoll from 'pino-roll';

export type FccLogger = Pick<Logger, 'debug' | 'info' | 'warn' | 'error'>;

function consoleDestination(env: NodeJS.ProcessEnv): DestinationStream {
  const pretty = env.LOG_FORMAT === 'json' ? undefined : prettyFactory({
    colorize: Boolean(process.stdout.isTTY && !env.NO_COLOR),
    customColors: 'info:green,warn:yellow,error:red',
    translateTime: 'SYS:HH:MM:ss.l', levelFirst: true,
    messageKey: 'message', ignore: 'service,severity',
  });
  return { write(line: string) {
    try {
      if (!pretty) {
        console.log(line.trimEnd());
        return;
      }
      const record = JSON.parse(line);
      // Serial and pump messages already contain the operator-facing details.
      const compact = typeof record.event === 'string' && (
        record.event.startsWith('serial_') || record.event === 'pump_status' ||
        record.event === 'poll_failed' || record.event === 'poll_recovered'
      );
      const { time, level, message } = record;
      console.log(pretty(compact ? { time, level, message } : record).trimEnd());
    }
    catch { /* A closed console must not interrupt a transaction. */ }
  } };
}

export async function createFccLogging(env: NodeJS.ProcessEnv = process.env) {
  const requestedLevel = env.LOG_LEVEL ?? 'info';
  const level = ['debug', 'info', 'warn', 'error', 'silent'].includes(requestedLevel) ? requestedLevel : 'info';
  const options: pino.LoggerOptions = {
    level, base: { service: 'dispensers-fcc' }, messageKey: 'message',
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (severity, level) => ({ level, severity }) },
    redact: { paths: ['authorization', 'Authorization', 'password', 'ptsPassword', 'PTS_PASSWORD', 'ptsUsername',
      'PTS_USERNAME', 'headers', 'body', 'raw', 'rawFrame', '*.authorization', '*.password', '*.ptsPassword'], remove: true },
  };
  const consoleStream = consoleDestination(env);
  const fallback = pino(options, consoleStream);
  const streams: pino.StreamEntry[] = [{ level: 'debug', stream: consoleStream }];
  let file: Awaited<ReturnType<typeof buildRoll>> | undefined;
  let fileFailed = false;
  function fileError() {
    if (fileFailed) return;
    fileFailed = true;
    fallback.error({ event: 'logging_unavailable', errorCode: 'LOG_FILE_UNAVAILABLE' }, 'FCC file logging unavailable');
  }
  if (env.LOG_TO_FILE !== 'false') {
    try {
      const output = file = await buildRoll({
        file: resolve(env.LOG_DIRECTORY ?? 'logs', 'fcc.log'), mkdir: true,
        frequency: 'daily', dateFormat: 'yyyy-MM-dd', size: '10m', maxLength: 1_048_576,
        limit: { count: 14, removeOtherLogFiles: true },
      });
      output.on('error', fileError);
      output.once('drop', () => fallback.warn({ event: 'log_buffer_full' }, 'FCC file log buffer full; a record was dropped'));
      streams.push({ level: 'debug', stream: { write(line: string) {
        if (!fileFailed) {
          try { output.write(line); } catch { fileError(); }
        }
      } } });
    } catch { fileError(); }
  }

  const logger: FccLogger = pino(options, pino.multistream(streams));
  let closing: Promise<void> | undefined;
  async function closeFile() {
    if (!file) return;
    if (fileFailed) { file.destroy(); return; }
    const closed = once(file, 'close', { signal: AbortSignal.timeout(1000) });
    try { file.end(); await closed; }
    catch {
      fileError();
      file.destroy();
      await closed.catch(() => {});
    }
  }
  return { logger, close: () => closing ??= closeFile() };
}
