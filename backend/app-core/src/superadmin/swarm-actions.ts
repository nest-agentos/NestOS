import {defaultDiscussionGroups, roomPath} from '@nestos/app-contracts';
import {workbenchHash} from '@nestos/app-contracts/routing';
import type {LocalApplicationServices, RoomChainStageDraft, RoomWorkflowOperatorPort} from '@nestos/app-contracts/services';
import type {PendingConfirmationRecord, SuperadminBatchItemRecord} from '@nestos/app-contracts/superadmin';
import {randomUUID} from '@nestos/common';
import {FSError} from '@nestos/vfs-core';
import {discussionGroups} from '../rooms/discussion-groups';
import {listTargets} from '../rooms/targets';
import type {SuperadminManagedAction} from './action-modules';

const projectId = 'root';
type Preview = Parameters<RoomWorkflowOperatorPort['preview']>[0];
type Services = Pick<LocalApplicationServices, 'vfs' | 'projects' | 'agentService'>;
type SwarmParams = {request: Omit<Extract<Preview, {playbook: unknown}>, 'operationId'>; confirmDigest: string; roster: string[]; title: string; mode: 'discussion' | 'chain'};
export type SwarmChoice = {mode: 'discussion' | 'chain'; title: string; topic: string; groupIds: string[]};

export class SuperadminSwarmActions {
    constructor(private readonly services: Services, private readonly workflows: RoomWorkflowOperatorPort,
        private readonly authorize: (projectId: string) => Promise<void>) {}

    private async groups() {
        const catalog = await discussionGroups(this.services.vfs, {kind: 'catalog', operationId: randomUUID()});
        const rows = catalog.kind === 'catalog' ? catalog.entries : [];
        return [...rows, ...defaultDiscussionGroups().filter(group => !rows.some(row => row.id === group.id))
            .map(group => ({...group, revision: 0}))].filter(row => row.group !== null);
    }

    async list() {
        return (await this.groups()).map(({id, group}) => ({id, name: group!.name}));
    }

    async preview(choice: SwarmChoice, sessionId: string, branch: string): Promise<SwarmParams> {
        const {stages, rootTokenBudget} = await this.stages(choice.groupIds);
        const discussion = choice.mode === 'discussion';
        const request = {projectId, initialInput: choice.topic, evidenceEntryIds: [],
            sessionSource: {sessionId, branch, keys: []},
            playbook: {title: choice.title, stages, ...(discussion ? {lifecycleMode: 'interactive' as const} : {}),
                policy: {maxDepth: 1, maxConcurrency: 1, rootTokenBudget,
                    wallClockTimeoutMs: 1_800_000, approvalTimeoutMs: 900_000}}};
        const result = await this.workflows.preview({...request, operationId: randomUUID()});
        const roster = result.resolvedPlan.nodes.flatMap((node, index) => node.executor.nodeKind === 'swarm_room'
            ? [`${index + 1}. ${node.executor.settings.title} · ` + node.executor.settings.members
                .map(member => `${member.displayName ?? member.alias} (${member.modelId})`).join(', ')] : []);
        return {request, confirmDigest: result.confirmDigest, roster, title: choice.title, mode: choice.mode};
    }

    private async stages(groupIds: string[]): Promise<{stages: RoomChainStageDraft[]; rootTokenBudget: number}> {
        const [groups, targets] = await Promise.all([this.groups(), listTargets(this.services, projectId, true)]);
        const connections = targets.filter(target => target.kind === 'connection');
        const target = connections.find(row => row.isDefault) ?? connections[0];
        if (!target) throw new FSError('ECAPABILITY', 'No available swarm model connection');
        const selected = groupIds.map(id => {
            const row = groups.find(group => group.id === id);
            if (!row?.group) throw new FSError('ENOENT', 'Discussion group is unavailable');
            const source = row.revision ? {kind: 'group' as const, id, revision: row.revision} :
                {kind: 'template' as const, id, settings: {...row.group.settings, title: row.group.name,
                    members: row.group.roles.map(role => ({...role, target: {kind: target.kind, id: target.id}}))}};
            return {stage: {source, connectionId: target.id}, tokens: row.group.settings.tokenBudget};
        });
        return {stages: selected.map(item => item.stage), rootTokenBudget: selected.reduce((sum, item) => sum + item.tokens, 0)};
    }

    action(scope: string): SuperadminManagedAction {
        return {id: 'swarm.create',
            inspect: async target => {
                if (target.scope !== scope || target.kind !== 'project' || target.id !== projectId)
                    throw new FSError('EACCES', 'Swarm proposal requires the management project');
                await this.authorize(projectId);
                return {revision: projectId, title: projectId};
            },
            apply: (record, item) => this.start(record, item),
            reconcile: (_record, item) => this.reconcile(item),
        };
    }

    private async start(record: PendingConfirmationRecord, item: SuperadminBatchItemRecord): Promise<SuperadminBatchItemRecord> {
        const {request, confirmDigest} = record.params.swarm as SwarmParams;
        const id = item.operationId;
        await this.workflows.change({...request, operationId: id, runId: id, branchId: id, kind: 'start', confirmDigest});
        return swarmReceipt(item);
    }

    private async reconcile(item: SuperadminBatchItemRecord): Promise<SuperadminBatchItemRecord | undefined> {
        const id = item.operationId;
        try {
            await this.workflows.readBranch({projectId, runId: id, branchId: id, operationId: randomUUID()});
            return swarmReceipt(item);
        } catch (error) {
            if ((error as {code?: string}).code === 'WORKFLOW_BRANCH_SCOPE') return undefined;
            throw error;
        }
    }
}

function swarmReceipt(item: SuperadminBatchItemRecord): SuperadminBatchItemRecord {
    return {...item, status: 'succeeded', runId: item.operationId, resultUrl: workbenchHash(roomPath(projectId, item.operationId))};
}
