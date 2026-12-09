import {createModuleLogger} from '@nestos/common';
import {isPermissionExemptTool, isToolPermission, type ToolPermissionDefault, type ToolPermissionMode} from '@nestos/llm-tasks/contracts';
import type {IFileSystem} from '@nestos/vfs-core';

const file = 'tool-permissions.seq';
const log = createModuleLogger('tool-permissions');

type StoredPermissionDefault = {permission: ToolPermissionMode | null; defaultRevision: number};

export class ToolPermissionDefaults {
    private readonly path: string;

    constructor(private readonly fs: IFileSystem, private readonly folder = '/etc') {
        this.path = `${folder.replace(/\/$/, '')}/${file}`;
    }

    async read(toolIds: string[]): Promise<Map<string, ToolPermissionDefault>> {
        const values = await this.fs.meta.seq!.getEntriesMany(toolIds.map(key => ({fileIdOrPath: this.path, key})));
        return new Map(toolIds.map((id, index) => [id, values[index] ? readEntry(values[index]!).value : {permission: null, defaultRevision: 0}]));
    }

    async save(id: string, value: ToolPermissionDefault, operationId: string): Promise<ToolPermissionDefault> {
        const start = Date.now();
        try {
            if (!operationId || !id || !valid(value)) throw permissionError('TOOL_PERMISSION_INVALID');
            if (isPermissionExemptTool(id)) throw permissionError('TOOL_PERMISSION_EXEMPT');
            await this.ensureFile();
            const seq = this.fs.meta.seq;
            if (!seq?.transaction) throw permissionError('TOOL_PERMISSION_STORE_UNAVAILABLE');
            const saved = await seq.transaction(async tx => {
                const raw = await tx.getEntry(this.path, id), current = raw ? readEntry(raw) : undefined;
                if (current?.operationId === operationId && current.value.defaultRevision === value.defaultRevision + 1
                    && current.value.permission === value.permission) return current.value;
                if ((current?.value.defaultRevision ?? 0) !== value.defaultRevision) throw permissionError('TOOL_PERMISSION_CONFIG_CHANGED');
                const next: StoredPermissionDefault = {permission: value.permission, defaultRevision: value.defaultRevision + 1};
                await tx.setEntry(this.path, id, JSON.stringify({value: next, operationId}));
                return next;
            });
            reportPermission('tool.defaults.save', operationId, start);
            return saved;
        } catch (error) {
            reportPermission('tool.defaults.save', operationId, start, error);
            throw error;
        }
    }

    private async ensureFile(): Promise<void> {
        if (await this.fs.driver.exists(this.path)) return;
        try {await this.fs.driver.createFile({parentPath: this.folder, name: file, type: 'seqfile', recursive: true});}
        catch (error) {if (!await this.fs.driver.exists(this.path)) throw error;}
    }
}

function valid(value: Pick<ToolPermissionDefault, 'permission' | 'defaultRevision'> | undefined): boolean {
    return !!value && Number.isSafeInteger(value.defaultRevision) && value.defaultRevision >= 0
        && (value.permission === null || isToolPermission(value.permission));
}

function readEntry(raw: string): {value: StoredPermissionDefault; operationId: string} {
    const entry = JSON.parse(raw) as {value: StoredPermissionDefault; operationId: string};
    if (!valid(entry?.value)) throw permissionError('TOOL_PERMISSION_CONFIG_INVALID');
    return {value: {permission: entry.value.permission, defaultRevision: entry.value.defaultRevision}, operationId: entry.operationId};
}

export function permissionError(code: string): Error {return Object.assign(new Error(code), {code});}

export function reportPermission(operation: string, operationId: string, start: number, error?: unknown, sessionId?: string): void {
    const code = (error as {code?: unknown})?.code;
    const data = {operation, operationId, sessionId, stage: 'persist', result: error ? 'failure' : 'success',
        code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : error ? 'TOOL_PERMISSION_FAILED' : undefined,
        durationMs: Date.now() - start};
    if (error) log.warn(operation, data); else log.info(operation, data);
}
