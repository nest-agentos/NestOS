import assert from 'node:assert/strict';
import {loadavg} from 'node:os';
import {Kernel, type SessionHandle} from '@nestos/durable-kernel';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import type {DagRunSpec} from '../src/contracts';
import {createBuiltinDagPluginRegistry} from '../src/flow/builtin-plugins';
import {DurableFlowExecutor} from '../src/flow/executor';
import {registerDurablePrograms} from '../src/flow/register-programs';
import {readyFlowNodes} from '../src/flow/scheduler-readiness';

function graph(size: number, serial: boolean): DagRunSpec {
    const nodes = Array.from({length: size}, (_, index) => ({id: 'v' + index, name: 'v' + index,
        plugin: 'builtin.transform', pluginVersion: '1.0.0', inputs: {},
        config: {operation: 'identity', outputName: 'result', type: 'text', value: 'ok'}}));
    const edges = !serial ? [] : nodes.slice(1).map((node, i) => ({
        id: 'e' + i, from: 'v' + i, to: node.id, input: 'input', output: 'result', kind: 'control' as const,
    }));
    return {nodes, edges, maxConcurrency: 16};
}

function report(start: number, detail: object) {
    console.log(JSON.stringify({...detail, ms: +(performance.now() - start).toFixed(2),
        load: loadavg()[0], rssMiB: Math.round(process.memoryUsage().rss / 1048576)}));
}

function readiness(size: number) {
    const spec = graph(size, true);
    const skipped = new Set(['v0']);
    const start = performance.now();
    const ready = readyFlowNodes({spec, nodes: spec.nodes.reverse(), edges: spec.edges, skipped, instances: new Map(),
        detachedNodes: new Set(), loopNodes: new Set(), routeEdgeIds: new Set(), backEdges: new Set(), edgeState: new Map(),
        dispatchOrder: [], callInputs: {}, maxIterations: () => 1, doneAt: () => false, latestDone: () => false});
    assert.equal(ready.length, 0);
    assert.equal(skipped.size, size);
    report(start, {stage: 'reverse skip', size});
}

async function verifyJoin(session: SessionHandle, ids: string[]) {
    const dependencies = ids.map((taskId, i) => ({taskId, nodeId: 'node' + i, input: 'k' + i}));
    const start = performance.now();
    const handle = await session.submit({program: {kind: 'flow.join', version: '1'}, input: {policy: {mode: 'all'}, dependencies}});
    const exit = await handle.wait({timeoutMs: 120000});
    assert.equal(exit.status, 'succeeded', exit.error?.message);
    const {results} = (exit.output as {outputs: {result: {content: {results: Record<string, string>}}}}).outputs.result.content;
    assert.equal(Object.keys(results).length, ids.length);
    assert.ok(dependencies.every(item => results[item.input] === 'ok'));
    report(start, {stage: 'all join', receipts: ids.length, steps: (await handle.status()).task.stepNumber});
}

async function run(size: number, concurrent: number, serial: boolean) {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()});
    const fs = await manager.openFileSystem('/');
    const kernel = new Kernel({catalog: {fs}, pollMs: 5});
    let scans = 0;
    const read = kernel.listSessionTasks.bind(kernel);
    kernel.listSessionTasks = (...args) => { scans++; return read(...args); };
    const executor = new DurableFlowExecutor({kernel, plugins: createBuiltinDagPluginRegistry()});
    try {
        kernel.registerStorageResolver({kind: 'test', resolve: async () => ({fs, rootPath: '/session'})});
        registerDurablePrograms(kernel);
        await kernel.initialize();
        const ids: string[] = [];
        const session = await kernel.createSession({id: 's', storage: {kind: 'test', locator: null}});
        const start = performance.now();
        await Promise.all(Array.from({length: concurrent}, async () => {
            const execution = await executor.submit('s', graph(size, serial));
            const exit = await execution.root.wait({timeoutMs: 120000});
            assert.equal(exit.status, 'succeeded', exit.error?.message);
            assert.equal(execution.nodes.size, size);
            for (const task of execution.nodes.values()) ids.push(task.id);
        }));
        await executor.waitIdle();
        assert.equal(scans, 0);
        report(start, {stage: serial ? 'serial' : 'wide', size, concurrent, scans});
        await verifyJoin(session, ids);
    } finally { kernel.dispose(); await executor.waitIdle(); await kernel.waitIdle(); await manager.dispose(); }
}

const [depth = 300, width = 48, runs = 1] = process.argv.slice(2).map(Number);
readiness(depth);
await run(width, runs, false);
await run(width, runs, true);
