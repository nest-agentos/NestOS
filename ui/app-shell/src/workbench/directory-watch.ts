import type { IFileSystem } from '@nestos/vfs-core';

/** Adapt committed file changes from the host's existing file system observation. */
export function directoryObservation(fs: IFileSystem, isVisible: () => boolean, onError: (error: unknown) => void) {
    const types = ['node:created', 'node:deleted', 'node:moved', 'node:renamed'] as const;
    return {isVisible, onError, subscribe: (invalidate: () => void) => {
        if (fs.onAny) return fs.onAny(event => {if ((types as readonly string[]).includes(event.type)) invalidate();});
        const stops = types.map(type => fs.on(type, invalidate));
        return () => stops.forEach(stop => stop());
    }};
}
