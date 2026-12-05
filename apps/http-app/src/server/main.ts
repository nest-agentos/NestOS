import { runHttpHost, reportHttpStartupFailure } from '@nestos/node-host/http';
import { fileURLToPath } from 'node:url';
const staticDir = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../../dist/' : '../dist/', import.meta.url));
const channelDir = import.meta.url.endsWith('.ts') ? undefined : fileURLToPath(new URL('../channel/', import.meta.url));
runHttpHost(process.argv.slice(2), staticDir, undefined, channelDir).catch(error => { reportHttpStartupFailure(error); process.exitCode = 1; });
