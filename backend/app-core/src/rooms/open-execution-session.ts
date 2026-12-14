import {KernelError, KernelErrorCode, type Kernel, type SessionHandle} from '@nestos/durable-kernel';
import {sessionDirectoryStorage} from '@nestos/llm-session';

const opening = new WeakMap<Kernel, Map<string, Promise<SessionHandle>>>();

/** Only storage initialization is shared. Each caller must acquire its own leases and submit its own request. */
export function openExecutionSession(kernel: Kernel, id: string): Promise<SessionHandle> {
    let sessions = opening.get(kernel);
    if (!sessions) {
        sessions = new Map();
        opening.set(kernel, sessions);
    }
    const pending = sessions.get(id);
    if (pending) return pending;
    const session = openOrCreate(kernel, id).finally(() => sessions.delete(id));
    sessions.set(id, session);
    return session;
}

async function openOrCreate(kernel: Kernel, id: string): Promise<SessionHandle> {
    const storage = sessionDirectoryStorage(id);
    try {return await kernel.openSession(id, storage);}
    catch (error) {
        if (!(error instanceof KernelError) || error.code !== KernelErrorCode.SESSION_NOT_FOUND) throw error;
        try {return await kernel.createSession({id, storage});}
        catch {return kernel.openSession(id, storage);}
    }
}
