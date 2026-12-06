import { expect, it, vi } from 'vitest';
import type { FSNode, IFileSystem } from '@nestos/vfs-core';
import { projectDirectoryNodes } from '../src/projects/project-directory';

it('shares transparent grouping with the tree while keeping normal directories lazy', async () => {
    const node = (path: string, transparent = false) => ({ path, metadata: { navigationTransparent: transparent } }) as FSNode;
    const children: Record<string, FSNode[]> = {
        '/folder:Project': [node('/folder:Project/folder:Group', true), node('/folder:Project/@files'), node('/folder:Project/@harness', true)],
        '/folder:Project/folder:Group': [node('/folder:Project/folder:Group/session')], '/folder:Project/@harness': [node('/folder:Project/@harness/profile')],
    };
    const read = vi.fn(async (path: string) => children[path]);
    const fs = { driver: { getChildren: read } } as unknown as IFileSystem;
    expect((await projectDirectoryNodes(fs, '/folder:Project')).map(row => row.path))
        .toEqual(['/folder:Project/folder:Group/session', '/folder:Project/@files', '/folder:Project/@harness/profile']);
    expect(read.mock.calls.map(([path]) => path).sort()).toEqual(['/folder:Project', '/folder:Project/@harness', '/folder:Project/folder:Group']);
});
