import type {ProjectFileReadingPositions} from '@nestos/app-contracts/services';
import {FSError, type IVFSManager} from '@nestos/vfs-core';

const directory = '/ui', name = 'file-reading-positions.seq', file = directory + '/' + name;

export function projectFileReadingPositions(vfs: IVFSManager): ProjectFileReadingPositions {
    return {
        read: (projectId, path) => readPosition(vfs, positionKey(projectId, path)),
        save: (projectId, path, line) => savePosition(vfs, positionKey(projectId, path), line),
    };
}

function positionKey(projectId: string, path: string): string {
    return JSON.stringify([projectId, path]);
}

async function readPosition(vfs: IVFSManager, key: string): Promise<number | null> {
    const fs = await vfs.openFileSystem('/etc');
    const seq = fs.meta.seq;
    if (!seq) throw new FSError('ECAPABILITY', 'Reading positions require SeqFile support');
    const [raw] = await seq.getEntriesMany([{fileIdOrPath: file, key}]);
    if (raw == null) return null;
    const line = Number(raw);
    if (!Number.isSafeInteger(line) || line < 1) throw new FSError('EIO', 'Invalid stored reading line');
    return line;
}

async function savePosition(vfs: IVFSManager, key: string, line: number): Promise<void> {
    if (!Number.isSafeInteger(line) || line < 1) throw new FSError('EINVAL', 'Invalid reading line');
    const fs = await vfs.openFileSystem('/etc');
    const seq = fs.meta.seq;
    if (!seq) throw new FSError('ECAPABILITY', 'Reading positions require SeqFile support');
    if (!await fs.driver.exists(file)) {
        try {await fs.driver.createFile({parentPath: directory, name, type: 'seqfile', recursive: true});}
        catch (error) {if (!(error instanceof FSError) || error.code !== 'EEXIST') throw error;}
    }
    await seq.setEntry(file, key, String(line));
}
