declare module 'pino-roll' {
  import { pino } from 'pino';

  export default function build(options: {
    file: string;
    size: string;
    frequency: string;
    dateFormat: string;
    mkdir: boolean;
    maxLength: number;
    limit: { count: number; removeOtherLogFiles: boolean };
  }): Promise<ReturnType<typeof pino.destination>>;
}
