import {canonical} from '../projects/harness-connection-policy';
import {sha256HexSync} from '@nestos/common';
import type {AgentDefinition, AgentPublishRequest, IAgentManagementService} from '@nestos/kernel-adapters/contracts';
import type {TargetRef} from '@nestos/llm-flow/contracts';
import {FSError} from '@nestos/vfs-core';
import type {ManagedAgentDirectory} from './managed-agent-directory';

interface Journal {get<T>(key: string): Promise<T | undefined>; update<T>(key: string, change: (old: T | undefined) => T): Promise<T>}
interface ManagedAgent {definition: AgentDefinition; digest: string; publication?: AgentPublishRequest; target?: TargetRef}

/** Ownership is journaled before creation; publication is reconciled by its original request. */
export async function publishManagedAgent(service: IAgentManagementService, journal: Journal, definition: AgentDefinition,
    scope: {directory: Pick<ManagedAgentDirectory, 'record'>; sessionId: string}): Promise<TargetRef> {
    if (!service.getAgentPublicationStatus || !service.getAgentPublicationReceipt || !service.publishAgent) throw new FSError('ECAPABILITY', 'Agent publication unavailable');
    const key = 'managed-agent:' + definition.id, digest = sha256HexSync(canonical(JSON.parse(JSON.stringify(definition))));
    const old = await journal.get<ManagedAgent>(key);
    if (!old && await service.getAgentConfig(definition.id)) throw new FSError('EEXIST', 'Managed Agent identity is already in use');
    let saved = await journal.update<ManagedAgent>(key, previous => {
        if (previous && previous.digest !== digest) throw new FSError('ECONFLICT', 'Managed Agent definition changed');
        return previous ?? {definition, digest};
    });
    await scope.directory.record([{id: definition.id, sessionId: scope.sessionId, name: definition.name}]);
    if (saved.target) return saved.target;
    if (!saved.publication) {
        const existing = await service.getAgentConfig(definition.id);
        if (existing) {
            const {availability: _availability, ...source} = existing;
            if (sha256HexSync(canonical(JSON.parse(JSON.stringify(source)))) !== digest) throw new FSError('ECONFLICT', 'Managed Agent source changed before publication');
        }
        if (!existing) await service.saveAgent(definition, {onDuplicate: 'error'});
        const status = await service.getAgentPublicationStatus(definition.id);
        saved = await journal.update<ManagedAgent>(key, previous => ({...previous!, publication: previous!.publication ?? {
            agentId: definition.id, operationId: 'publish-' + definition.id, expectedSourceDigest: status.sourceDigest,
            expectedRevisionDigest: status.draftDigest, expectedPublishedVersion: status.latest?.target.version ?? null}}));
    }
    const published = await service.getAgentPublicationReceipt(saved.publication!) ?? await service.publishAgent(saved.publication!);
    await journal.update<ManagedAgent>(key, previous => ({...previous!, target: published.target}));
    return published.target;
}
