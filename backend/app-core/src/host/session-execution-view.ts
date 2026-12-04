import {KernelError, KernelErrorCode} from '@nestos/durable-kernel';
import type {ApplicationKernelPort, SessionExecutionTask} from '@nestos/app-contracts/services';

/** Keep durable payloads on the host. The current Kernel port scans the Session's Task records. */
export async function readSessionExecution(kernel: ApplicationKernelPort, sessionId: string): Promise<SessionExecutionTask[]> {
    try {
        const tasks = await kernel.listSessionTasks(sessionId);
        return tasks.flatMap(({id, rootTaskId, sessionId, status, control, interactions}) => {
            if (status === 'succeeded' || status === 'failed' || status === 'cancelled') return [];
            return [{id, rootTaskId, sessionId, status, epoch: control?.epoch ?? 0,
                interactions: Object.fromEntries(Object.entries(interactions).filter(([, item]) => item.status === 'pending'))}];
        });
    } catch (error) {
        if (error instanceof KernelError && error.code === KernelErrorCode.SESSION_NOT_FOUND) return [];
        throw error;
    }
}
