import { HTTP_AUTH_PROTOCOL, runHttpHost, reportHttpStartupFailure } from '@nestos/node-host/http';
import { fileURLToPath } from 'node:url';
export const requiredHttpAuth = 'nestos-http-explicit-auth-v1';
if (HTTP_AUTH_PROTOCOL !== requiredHttpAuth) throw new Error('HTTPD_AUTH_PROTOCOL_REQUIRED');
const staticDir = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../../dist/' : '../dist/', import.meta.url));
const channelDir = import.meta.url.endsWith('.ts') ? undefined : fileURLToPath(new URL('../channel/', import.meta.url));
runHttpHost(process.argv.slice(2), staticDir, undefined, channelDir).catch(error => { reportHttpStartupFailure(error); process.exitCode = 1; });
