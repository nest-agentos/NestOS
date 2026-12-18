import {expect, it, vi} from 'vitest';
import {SnapshotCache} from '@nestos/app-transport/http';
import {bootstrapView, type BootstrapClient} from '../../node-host/src/http/view-bootstrap';

interface FileFixture {
    path?: string;
    type?: string;
    size?: number;
    revision?: string;
    change?: boolean;
    failure?: boolean;
    bytes?: Uint8Array;
}

async function prepare({path = '/one.md', type = 'file', size = 4, revision, change, failure,
    bytes = new TextEncoder().encode('text')}: FileFixture) {
    let notify!: (event: unknown) => void;
    const getNode = async () => ({type, size, path});
    const readContent = vi.fn(async (_path: string, options: {onRevision(value?: string): void}) => {
        if (failure) throw Object.assign(new Error('read failed'), {code: 'ENOENT'});
        if (change) notify({type: 'node:renamed'});
        options.onRevision(revision);
        return bytes.buffer;
    });
    const fs = {revision: 3, onAny(listener: typeof notify) {notify = listener; return vi.fn();}, driver: {getNode, readContent}};
    const root = {backend: {}, services: {vfs: {openFileSystem: async () => fs}}};
    const bootstrap = vi.fn(async (value: unknown) => value);
    const client = {peer: {bootstrap}, notifications: {enqueueView: vi.fn()}, view: {root}} as unknown as BootstrapClient;
    const reply = await bootstrapView(client, {startup: {read: {}, fileWorkspace: 'notes', filePath: path,
        fileText: true, observeFiles: true}}, new SnapshotCache());
    return {client, readContent, reply};
}

it.each([{path: '/one.png'}, {size: 65537}, {size: -1}, {type: 'symlink'}, {type: 'directory'}, {type: 'seqfile'}])(
    'skips unsupported initial text targets %o', async options => {
        const {reply, readContent} = await prepare(options);
        expect(readContent).not.toHaveBeenCalled();
        expect(reply).not.toHaveProperty('fileText');
    });

it.each([
    {revision: undefined}, {revision: 'v1', failure: true}, {revision: 'v1', bytes: new Uint8Array(5)},
    {revision: 'v1', bytes: new Uint8Array([0xff, 1, 2, 3])}, {revision: 'v1', bytes: new Uint8Array(4)},
])('falls back to live reads for failed, unversioned, resized or non-text data %o', async options => {
    const {reply, readContent} = await prepare(options);
    expect(readContent).toHaveBeenCalledExactlyOnceWith('/one.md', expect.objectContaining({encoding: 'binary', length: 5}));
    expect(reply).not.toHaveProperty('fileText');
});

it('invalidates bytes and metadata when a rename occurs during the versioned read', async () => {
    const {reply, readContent} = await prepare({revision: 'v1', change: true});
    expect(readContent).toHaveBeenCalledOnce();
    expect(reply).not.toHaveProperty('initialWorkspace.metadata');
    expect(reply).not.toHaveProperty('fileText');
});

it('keeps the first file read out of the retained bootstrap even without a cache dictionary', async () => {
    const {client, reply} = await prepare({revision: 'v1'});
    expect(reply).toMatchObject({fileText: {path: '/one.md', revision: 'v1', text: 'text'}});
    expect(await client.bootstrap).not.toHaveProperty('fileText');
});
