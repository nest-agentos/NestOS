import {KernelError, KernelErrorCode, taskStat, type Kernel} from '@nestos/durable-kernel';
import type {IndependentCallService, SessionRepository} from '@nestos/llm-session';
import {FSError} from '@nestos/vfs-core';

type ArchivePorts = {kernel: Kernel; repository: SessionRepository; ready(): {calls: IndependentCallService}};
export type ArchivePermit = () => boolean | Promise<boolean>;

/** Archive only the caller and the execution owned by its recorded invocation. */
export async function archiveTwinExecution(ports: ArchivePorts, sessionId: string, operation: 'tool' | 'collect' | 'scan',
    archivedAt: number, active: ArchivePermit): Promise<boolean> {
    if (!await active()) return false;
    const caller = await manifest(ports.repository, sessionId);
    const childId = operation === 'tool' ? `${sessionId}-tool` : caller
        ? await independentChild(ports, sessionId, operation) : undefined;
    const child = childId ? await manifest(ports.repository, childId) : undefined;
    if (child && operation !== 'tool' && child.parentSessionId !== sessionId) throw new Error('TWIN_ARCHIVE_SESSION_BINDING_CHANGED');
    const sessions = [child, caller].filter(row => row !== undefined);
    const pending = sessions.filter(row => row.archivedAt === undefined);
    if (!pending.length) return true;
    if (!(await Promise.all(sessions.map(row => settled(ports.kernel, row.id)))).every(Boolean)) return false;
    for (const row of pending) {
        if (!await active()) return false;
        await ports.repository.updateManifest(row.id, {archivedAt});
    }
    return true;
}

async function manifest(repository: SessionRepository, id: string) {
    try {return await repository.getManifest(id);}
    catch (error) {if (!(error instanceof FSError && error.code === 'ENOENT')) throw error;}
}

async function independentChild(ports: ArchivePorts, sessionId: string, operation: 'collect' | 'scan') {
    const calls = await ports.ready().calls.list({sessionId});
    return calls.find(({receipt}) => receipt.callerSessionId === sessionId && receipt.operationId === operation)?.receipt.executionSessionId;
}

async function settled(kernel: Kernel, id: string): Promise<boolean> {
    try {return (await kernel.listSessionTasks(id)).every(task => taskStat(task).settled);}
    catch (error) {if (error instanceof KernelError && error.code === KernelErrorCode.SESSION_NOT_FOUND) return true; throw error;}
}
