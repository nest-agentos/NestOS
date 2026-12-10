import {createHash} from 'node:crypto';
import type {HarnessClient} from '@nestos/cells-driver';
import {FSError} from '@nestos/vfs-core';
import {billedHarnessForProfile, type HarnessBudgetScope} from '../storage/harness-model-budgets';
import type {ApplicationRuntime} from '@nestos/app-core';

type Projects = ApplicationRuntime['projects'];

export async function stopManagedHarnessTurns(projects: Projects, scope: HarnessBudgetScope, period: string, isBlocked: () => boolean) {
    const mounts = projects.remoteMounts;
    if (!mounts) return 0;
    const targets = (await projects.storedProjectSummaries()).flatMap(({id}) => {
        const mount = mounts.list(id).find(row => row.at === '/' && row.managed === 'active' && row.serverId === scope.vmId);
        const profiles = mount?.harnessProfileIds?.filter(profile => billedHarnessForProfile(scope.userId, profile) === scope.harness);
        return profiles?.length ? [{id, profiles}] : [];
    });
    const signal = AbortSignal.timeout(15_000);
    let stopped = 0;
    for (const {id, profiles} of targets) {
        if (!isBlocked()) break;
        const client = await mounts.projectHarness(id, {signal, requireRegistered: true});
        try {
            for (const profile of profiles)
                stopped += await interruptListedTurns(client, profile, scope, period, {signal}, isBlocked);
        }
        finally {await client.close();}
    }
    return stopped;
}

async function interruptListedTurns(client: HarnessClient, profile: string, scope: HarnessBudgetScope, period: string,
    options: {signal: AbortSignal}, isBlocked: () => boolean) {
    const {epoch} = await client.profiles(options);
    let cursor: string | undefined, stopped = 0;
    for (let page = 0; page < 8; page++) {
        const result = await client.list(profile, {cursor, limit: 50}, options);
        for (const session of result.sessions) {
            if (!isBlocked()) return stopped;
            if (!session.activeTurnId) continue;
            const identity = [scope.userId, scope.vmId, profile, period, session.id, session.activeTurnId];
            const requestId = 'harness-budget-' + createHash('sha256').update(JSON.stringify(identity)).digest('hex');
            await client.interrupt(profile, session.id, session.activeTurnId, {...options, requestId, epoch});
            stopped++;
        }
        if (!result.nextCursor) return stopped;
        cursor = result.nextCursor;
    }
    throw new FSError('EIO', 'Additional managed sessions require quota stop reconciliation');
}
