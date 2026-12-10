import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {deployHttpd} from '../httpd-deploy.mjs';
import {launchHealth} from '../httpd-launch-health.mjs';
function fixture() {
    const calls = [], logs = [], state = {serviceId: 'service', currentRelease: 'before', desiredState: 'running', args: []};
    const ports = {read: async () => state, alive: async () => true, pause: async () => {}, health: () => async version => {calls.push(['health', version]); return true;},
        switch: async args => {calls.push(['switch', args]);}, log: row => logs.push(row)};
    const build = async args => {calls.push(['build', args]); return 'after';};
    return {calls, logs, state, ports, build, run: (args = []) => deployHttpd('/source', '/releases', args, build, ports)};
}
test('builds without activation and fences switching with the pre-build service and version', async () => {
    const f = fixture(); await f.run(['--no-cache']);
    assert.deepEqual(f.calls.map(row => row[0]), ['health', 'build', 'switch', 'health']);
    assert.deepEqual(f.calls[1], ['build', ['--no-cache', '--no-activate']]);
    const values = f.calls[2][1]; assert.equal(values[0], 'after');
    assert.equal(values[values.indexOf('--expected-current') + 1], 'before');
    assert.equal(values[values.indexOf('--service-id') + 1], 'service');
    assert.equal(values[values.indexOf('--operation-id') + 1], f.logs[0].operationId);
    assert.deepEqual(f.logs.at(-1), {...f.logs.at(-1), stage: 'health', result: 'success', version: 'after'});
});
test('does not switch when build fails and records the failed stage', async () => {
    const f = fixture(); const build = async () => {throw Object.assign(new Error('build failed'), {code: 'BUILD_FAILED'});};
    await assert.rejects(deployHttpd('/source', '/releases', [], build, f.ports), {code: 'BUILD_FAILED'});
    assert.equal(f.calls.some(row => row[0] === 'switch'), false); assert.equal(f.logs.at(-1).stage, 'build');
});
test('refuses to deploy over a changed version and preserves the switch failure', async () => {
    const f = fixture(); f.ports.switch = async () => {throw Object.assign(new Error('changed'), {code: 'HTTPD_VERSION_CHANGED'});};
    await assert.rejects(f.run(), {code: 'HTTPD_VERSION_CHANGED'});
    assert.equal(f.logs.at(-1).stage, 'switch'); assert.equal(f.logs.at(-1).result, 'failure');
});
test('builds and starts the release without an existing launcher', async () => {
    const f = fixture(); f.ports.alive = async () => false; f.ports.read = async () => undefined;
    f.ports.start = async (state, version, id) => {f.calls.push(['start', state, version, id]);};
    assert.equal(await f.run(), 'after');
    assert.deepEqual(f.calls, [['build', ['--no-activate']], ['start', undefined, 'after', f.logs[0].operationId], ['health', 'after']]);
});
test('does not build over an unhealthy running launcher', async () => {
    const f = fixture(); f.ports.health = () => async () => false;
    await assert.rejects(f.run(), {code: 'HTTPD_HEALTH_CHECK_FAILED'}); assert.equal(f.calls.length, 0);
});
test('retries a transient health failure before building and records the probe cause', async () => {
    const f = fixture();
    let missed = 0;
    f.ports.health = () => async (version, onFailure) => {
        f.calls.push(['health', version]);
        if (version !== 'before' || ++missed > 2) return true;
        onFailure({code: 'HTTPD_HEALTH_PROBE_TIMEOUT'});
        return false;
    };
    assert.equal(await f.run(), 'after');
    assert.deepEqual(f.calls.map(row => row[0]), ['health', 'health', 'health', 'build', 'switch', 'health']);
    assert.deepEqual(f.logs.filter(row => row.result === 'probe-failed').map(row => [row.stage, row.attempt, row.code]), [
        ['preflight', 1, 'HTTPD_HEALTH_PROBE_TIMEOUT'], ['preflight', 2, 'HTTPD_HEALTH_PROBE_TIMEOUT']
    ]);
});
test('does not report successful deployment if the final runtime version is unhealthy', async () => {
    const f = fixture(); f.ports.health = () => async version => version === 'before';
    await assert.rejects(f.run(), {code: 'HTTPD_HEALTH_CHECK_FAILED'});
    assert.equal(f.logs.at(-1).stage, 'health'); assert.equal(f.logs.at(-1).result, 'failure');
});
test('rejects activation and unrelated build flags before side effects', async () => {
    const f = fixture(); await assert.rejects(f.run(['--share-main']), {code: 'HTTPD_DEPLOY_INVALID_OPTIONS'}); assert.equal(f.calls.length, 0);
});

test('skips switching when the build reuses the healthy running release', async () => {
    const f = fixture();
    const build = async () => f.state.currentRelease;
    assert.equal(await deployHttpd('/source', '/releases', [], build, f.ports), 'before');
    assert.deepEqual(f.calls, [['health', 'before'], ['health', 'before']]);
    assert.equal(f.logs.at(-1).result, 'unchanged');
});
test('does not report unchanged if the launcher switched while building', async () => {
    const f = fixture();
    const build = async () => {
        f.ports.read = async () => ({...f.state, currentRelease: 'changed'});
        return 'before';
    };
    const ports = {...f.ports, read: () => f.ports.read()};
    await assert.rejects(deployHttpd('/source', '/releases', [], build, ports), {code: 'HTTPD_VERSION_CHANGED'});
    assert.deepEqual(f.calls, [['health', 'before']]);
});

test('health probe classifies a stalled connection, HTTP error and version mismatch', async () => {
    let attempt = 0;
    const server = createServer((_request, response) => {
        attempt++;
        if (attempt === 1) return;
        if (attempt === 2) {response.writeHead(503).end(); return;}
        response.end(JSON.stringify({ready: true, version: attempt === 3 ? 'other' : 'ready'}));
    });
    const root = await mkdtemp(path.join(os.tmpdir(), 'httpd-deploy-health-'));
    try {
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const url = `http://127.0.0.1:${server.address().port}/api/health`;
        await writeFile(path.join(root, 'nestos.json'), JSON.stringify({http: {launcher: {health: {url}}}}));
        const probe = launchHealth(root, [], 'release');
        const codes = [];
        for (let i = 0; i < 3; i++) assert.equal(await probe('ready', details => codes.push(details.code)), false);
        assert.deepEqual(codes, ['HTTPD_HEALTH_PROBE_TIMEOUT', 'HTTPD_HEALTH_HTTP_STATUS', 'HTTPD_HEALTH_VERSION_MISMATCH']);
        assert.equal(await probe('ready'), true);
    } finally {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await rm(root, {recursive: true, force: true});
    }
});
