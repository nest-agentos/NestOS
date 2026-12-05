import { describe, expect, it } from 'vitest';
import { applyDescriptorPatch, descriptorChanges, type Descriptor } from '@nestos/app-transport/rpc';

function eventDescriptor(events: Array<{ sequence: number; topic: string; payload: string }>, version: number): Descriptor {
    return {
        id: 'wb-1',
        kind: 'ConversationWorkbenchView',
        version,
        methods: ['eventSnapshot'],
        fields: {},
        snapshots: {
            eventSnapshot: {
                $object: {
                    cursor: events.at(-1)?.sequence ?? 0,
                    firstSequence: events[0]?.sequence ?? 1,
                    events: events.map(e => ({ $object: e })),
                },
            },
        },
        lookups: {},
    };
}

describe('view-cache sliding window array patch', () => {
    it('encodes a shifted ring buffer as a small arrayWindow patch and reconstructs identically', () => {
        const make = (seq: number) => ({ sequence: seq, topic: 'session', payload: 'x'.repeat(800) });
        const initial = Array.from({ length: 256 }, (_, i) => make(i + 1));
        const shifted = [...initial.slice(3), make(257), make(258), make(259)];

        const prev = eventDescriptor(initial, 1);
        const next = eventDescriptor(shifted, 2);
        const changes = descriptorChanges(prev, next);

        const patchBytes = Buffer.byteLength(JSON.stringify(changes));
        expect(patchBytes).toBeLessThan(6000);
        expect(changes.some(c => c.arrayWindow?.drop === 3 && c.arrayWindow.append.length === 3)).toBe(true);

        const reconstructed = applyDescriptorPatch(prev, { id: 'wb-1', baseVersion: 1, version: 2, changes });
        expect(reconstructed).toEqual(next);
    });

    it('handles byte-cap eviction where the sliding window shrinks', () => {
        const make = (seq: number) => ({ sequence: seq, topic: 'session', payload: 'y'.repeat(500) });
        const initial = Array.from({ length: 20 }, (_, i) => make(i + 1));
        const shrunk = [...initial.slice(5), make(21)];

        const prev = eventDescriptor(initial, 1);
        const next = eventDescriptor(shrunk, 2);
        const changes = descriptorChanges(prev, next);

        expect(changes.some(c => c.arrayWindow?.drop === 5 && c.arrayWindow.append.length === 1)).toBe(true);
        const reconstructed = applyDescriptorPatch(prev, { id: 'wb-1', baseVersion: 1, version: 2, changes });
        expect(reconstructed).toEqual(next);
    });

    it('truncates shrunk history arrays without re-sending unchanged large prefixes', () => {
        const heavy = { $object: { id: 'm1', output: 'z'.repeat(80_000) } };
        const prev: Descriptor = {
            id: 'sm-1', kind: 'SessionManagementPort', version: 1, methods: ['getSnapshot'], fields: {}, lookups: {},
            snapshots: { getSnapshot: { $object: { histories: { $object: { s: [heavy, { $object: { id: 'm2', output: 'ok' } }, { $object: { id: 'temp', output: '' } }] } } } } },
        };
        const next: Descriptor = {
            ...prev, version: 2,
            snapshots: { getSnapshot: { $object: { histories: { $object: { s: [heavy, { $object: { id: 'm2', output: 'ok done' } }] } } } } },
        };
        const changes = descriptorChanges(prev, next);
        expect(Buffer.byteLength(JSON.stringify(changes))).toBeLessThan(1000);
        expect(changes.some(c => c.arrayTruncate === 2)).toBe(true);
        expect(applyDescriptorPatch(prev, { id: 'sm-1', baseVersion: 1, version: 2, changes })).toEqual(next);
    });
});
