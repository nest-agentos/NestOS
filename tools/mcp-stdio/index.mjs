import {loadConfig} from './config.mjs';
import {createForwarder} from './https.mjs';
import {relay} from './relay.mjs';

const write = output => value => new Promise(resolve => output.write(JSON.stringify(value) + '\n', resolve));
const log = write(process.stderr);
process.stdout.on('error', () => process.exit(1));
process.stderr.on('error', () => process.exit(1));

function trustedLaunch() {
    const debug = ['NODE_OPTIONS', 'NODE_DEBUG', 'NODE_DEBUG_NATIVE', 'NODE_TLS_REJECT_UNAUTHORIZED'];
    return process.argv.length === 3 && !process.execArgv.length && !debug.some(name => process.env[name]);
}

async function main() {
    if (!trustedLaunch()) return fail('MCP_LAUNCH_DENIED');
    let config;
    try {
        config = await loadConfig(process.argv[2]);
    } catch {
        return fail('MCP_CONFIG_INVALID');
    }
    await relay(process.stdin, createForwarder(config), write(process.stdout), log);
}

function fail(code) {
    process.exitCode = 1;
    return log({operation: 'mcp.stdio', stage: 'launch', result: 'failure', code});
}

await main().catch(() => fail('MCP_STDIO_ERROR'));
