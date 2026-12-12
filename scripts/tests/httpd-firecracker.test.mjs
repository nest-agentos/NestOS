import assert from 'node:assert/strict';
import {test} from 'node:test';
import {prepareManagedHost, prepareRestartLocalCells} from '../httpd-restart-dependencies.mjs';

const unit = 'firecracker-server.service';
const unitStatus = (load, active) => `LoadState=${load}\nActiveState=${active}\n`;

test('only queues inactive enabled hosts and keeps HTTP available on failure', () => {
    for (const [active, enabled, expected] of [
        ['active','enabled',false], ['activating','enabled',false], ['inactive','disabled',false],
        ['inactive','enabled',true], ['failed','enabled',true],
    ]) {
        const calls = [];
        prepareManagedHost('test-host', (...args) => {
            calls.push(args);
            if (args[1][0] === 'show') return unitStatus('loaded',active) + 'UnitFileState=' + enabled;
            throw Object.assign(new Error('denied'), {code:'SUDO_AUTHORIZATION_REQUIRED'});
        });
        assert.deepEqual(calls.slice(1), expected ? [['systemctl',['--no-block','start',unit],true]] : []);
    }
});

test('starts the installed local Cells service only when inactive and confirms readiness', () => {
    const local = 'nestos-cells-local.service';
    const show = ['systemctl', ['show', '--property=LoadState,ActiveState', local]];
    const startLocal = ['systemctl', ['start', local], true];
    for (const [initial, expected] of [
        [unitStatus('not-found', 'inactive'), [show]],
        [unitStatus('loaded', 'active'), [show]],
        [unitStatus('loaded', 'failed'), [show, startLocal, show]],
    ]) {
        const calls = [];
        prepareRestartLocalCells('test-restart', (...call) => {
            calls.push(call);
            return calls.length === 1 ? initial : unitStatus('loaded', 'active');
        });
        assert.deepEqual(calls, expected);
    }
    assert.throws(() => prepareRestartLocalCells('test-restart', () => unitStatus('loaded', 'failed')),
        {code: 'CELLS_LOCAL_NOT_ACTIVE', message: /^cells\.local\.start:/});
});
