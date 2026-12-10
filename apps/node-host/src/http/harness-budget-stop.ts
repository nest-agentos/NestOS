import {createHash} from 'node:crypto';
import type {HarnessClient} from '@nestos/cells-driver';
import {FSError} from '@nestos/vfs-core';
import type {HarnessBudgetScope} from '../storage/harness-model-budgets';
import type {ApplicationRuntime} from '@nestos/app-core';

type Projects = ApplicationRuntime['projects'];

export async function stopManagedHarnessTurns(projects: Projects, scope: HarnessBudgetScope, period: string, isBlocked: () => boolean) {
    const mounts = projects.remoteMounts;
    if (!mounts) return 0;
    const projectIds = (await projects.storedProjectSummaries()).filter(({id}) => mounts.list(id).some(
        mount => mount.at === '/' && mount.managed === 'active' && mount.serverId === scope.vmId &&
            mount.harnessProfileIds?.includes(scope.harness))).map(({id}) => id);
    const signal = AbortSignal.timeout(15_000);
    let stopped = 0;
    for (const projectId of projectIds) {
        if (!isBlocked()) break;
        const client = await mounts.projectHarness(projectId, {signal, requireRegistered: true});
        try {stopped += await interruptListedTurns(client, scope, period, {signal}, isBlocked);}
        finally {await client.close();}
    }
    return stopped;
}

async function interruptListedTurns(client: HarnessClient, scope: HarnessBudgetScope, period: string,
    options: {signal: AbortSignal}, isBlocked: () => boolean) {
    const {epoch} = await client.profiles(options);
    let cursor: string | undefined, stopped = 0;
    for (let page = 0; page < 8; page++) {
        const result = await client.list(scope.harness, {cursor, limit: 50}, options);
        for (const session of result.sessions) {
            if (!isBlocked()) return stopped;
            if (!session.activeTurnId) continue;
            const identity = [scope.userId, scope.vmId, scope.harness, period, session.id, session.activeTurnId];
            const requestId = 'harness-budget-' + createHash('sha256').update(JSON.stringify(identity)).digest('hex');
            await client.interrupt(scope.harness, session.id, session.activeTurnId, {...options, requestId, epoch});
            stopped++;
        }
        if (!result.nextCursor) return stopped;
        cursor = result.nextCursor;
    }
    throw new FSError('EIO', 'Additional managed sessions require quota stop reconciliation');
}
