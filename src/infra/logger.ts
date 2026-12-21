import pino from 'pino';
import { config } from '../config';

export const logger = pino({
  level: config.isTest ? 'silent' : config.logLevel,
  base: { service: 'tomato-live' },
  redact: ['req.headers.authorization', 'req.headers["x-signature"]', 'headers.authorization'],
  ...(config.isProd || config.isTest
    ? {}
    : { transport: { target: 'pino-pretty', options: { colorize: true, singleLine: true } } }),
});
