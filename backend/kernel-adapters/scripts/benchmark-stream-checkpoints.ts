import {strict as assert} from 'node:assert';
import {loadavg} from 'node:os';
import {setTimeout as wait} from 'node:timers/promises';
import {StreamCheckpoints} from '../src/effects/stream-checkpoints';

const chunk = 'x'.repeat(20);
const chunks = 1024;
const expected = chunk.repeat(chunks);

async function produce(record: (units: number) => void) {
    let written = '', writing = false;
    const stream = new StreamCheckpoints(async batch => {
        assert(!writing);
        writing = true;
        assert(Array.isArray(batch) && batch.length <= 32);
        const delta = batch.map(item => item.delta).join('');
        assert(delta.length <= 16 * 1024);
        record(delta.length);
        await wait(1);
        written += delta;
        writing = false;
    });
    for (let index = 1; index <= chunks; index++) {
        await stream.push('stream:content', chunk);
        if (index % 128 === 0) await wait(0);
    }
    await stream.flush();
    assert.equal(written, expected);
}

async function run(streams: number) {
    const start = performance.now(), load = loadavg()[0];
    let checkpoints = 0, maxUnits = 0;
    const record = (units: number) => { checkpoints++; maxUnits = Math.max(maxUnits, units); };
    await Promise.all(Array.from({length: streams}, () => produce(record)));
    console.log(JSON.stringify({node: process.version, streams, deltas: streams * chunks, checkpoints, maxUnits,
        durationMs: Number((performance.now() - start).toFixed(2)), load, endLoad: loadavg()[0],
        rssMiB: Math.round(process.memoryUsage().rss / 1024 / 1024)}));
}

await run(1);
await run(1000);
