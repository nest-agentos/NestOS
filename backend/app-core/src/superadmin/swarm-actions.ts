import {defaultDiscussionGroups, roomPath} from '@nestos/app-contracts';
import {workbenchHash} from '@nestos/app-contracts/routing';
import type {LocalApplicationServices, RoomChainStageDraft, RoomWorkflowOperatorPort, WorkflowSessionRef} from '@nestos/app-contracts/services';
import type {PendingConfirmationRecord, ResourceRef, SuperadminBatchItemRecord, SuperadminSwarmProject} from '@nestos/app-contracts/superadmin';
import {randomUUID} from '@nestos/common';
import {FSError} from '@nestos/vfs-core';
import type {ProjectService} from '../projects/project-service';
import {identifyProject} from './project-target';
import {discussionGroups} from '../rooms/discussion-groups';
import {listTargets} from '../rooms/targets';
import type {SuperadminManagedAction} from './action-modules';

const MANAGEMENT_SWARM_PROJECT = 'root';
type Preview = Parameters<RoomWorkflowOperatorPort['preview']>[0];
type Services = Pick<LocalApplicationServices, 'vfs' | 'agentService'> & {projects: ProjectService};
type SwarmRequest=Omit<Extract<Preview,{playbook:unknown}>,'operationId'> | Omit<Extract<Preview,{benchmark:unknown}>,'operationId'>;
type SwarmParams = {source?: WorkflowSessionRef; project?: SuperadminSwarmProject & {revision: string}; request: SwarmRequest; confirmDigest: string; roster: string[]; title: string; mode: 'discussion' | 'chain'; demoBudget?:number};
export type SwarmChoice = {mode: 'discussion' | 'chain'; title: string; topic: string; groupIds: string[]; demo?:'ic-due-diligence' | 'order-review'};

export class SuperadminSwarmActions {
    constructor(private readonly services: Services, private readonly workflows: RoomWorkflowOperatorPort,
        private readonly requireWrite: (projectId: string) => void, private readonly actorId: string) {}

    async projects(): Promise<SuperadminSwarmProject[]> {
        return (await this.services.projects.list()).flatMap(({project: {id}, displayName, name}) => {
            try {this.requireWrite(id);} catch (error) {
                if (error instanceof FSError && error.code === 'EACCES') return [];
                throw error;
            }
            return [{id, name: displayName ?? name}];
        });
    }

    private async project(projectId: string) {
        const row = await this.services.projects.get(projectId);
        this.requireWrite(projectId);
        const {binding} = identifyProject(this.services.projects, row, this.actorId);
        return {id: projectId, name: row.displayName ?? row.name, revision: binding};
    }

    private async groups() {
        const catalog = await discussionGroups(this.services.vfs, {kind: 'catalog', operationId: randomUUID()});
        const rows = catalog.kind === 'catalog' ? catalog.entries : [];
        return [...rows, ...defaultDiscussionGroups().filter(group => !rows.some(row => row.id === group.id))
            .map(group => ({...group, revision: 0}))].filter(row => row.group !== null);
    }

    async list() {
        return (await this.groups()).map(({id, group}) => ({id, name: group!.name, tokenBudget: group!.settings.tokenBudget}));
    }

    async preview(choice: SwarmChoice, sessionId: string, branch: string, projectId = MANAGEMENT_SWARM_PROJECT, budgetOverride?: number): Promise<SwarmParams> {
        const project = await this.project(projectId);
        if (choice.demo) return this.previewDemo(choice,{sessionId,branch},project);
        const {stages, rootTokenBudget: defaultBudget} = await this.stages(choice.groupIds, projectId);
        const rootTokenBudget = validateBudget(budgetOverride) ?? defaultBudget;
        const source = {sessionId, branch};
        const discussion = choice.mode === 'discussion';
        const request = {projectId, initialInput: choice.topic, evidenceEntryIds: [],
            ...(projectId === MANAGEMENT_SWARM_PROJECT ? {sessionSource: {...source, keys: []}} : {}),
            playbook: {title: choice.title, stages, ...(discussion ? {lifecycleMode: 'interactive' as const} : {}),
                policy: {maxDepth: 1, maxConcurrency: 1, rootTokenBudget,
                    wallClockTimeoutMs: 1_800_000, approvalTimeoutMs: 900_000}}};
        const result = await this.workflows.preview({...request, operationId: randomUUID()});
        const roster = result.resolvedPlan.nodes.flatMap((node, index) => node.executor.nodeKind === 'swarm_room'
            ? [`${index + 1}. ${node.executor.settings.title} · ` + node.executor.settings.members
                .map(member => `${member.displayName ?? member.alias} (${member.modelId})`).join(', ')] : []);
        return {source, project, request, confirmDigest: result.confirmDigest, roster, title: choice.title, mode: choice.mode};
    }

    private async previewDemo(choice:SwarmChoice,source:WorkflowSessionRef,project:NonNullable<SwarmParams['project']>):Promise<SwarmParams> {
        if (project.id!==MANAGEMENT_SWARM_PROJECT) throw new FSError('EINVAL','Swarm demos use the management project');
        const connections=(await listTargets(this.services,project.id,true)).filter(target=>target.kind==='connection');
        const connection=connections.find(target=>target.isDefault) ?? connections[0];
        if (!connection) throw new FSError('ECAPABILITY','No available swarm model connection');
        const scenario = choice.demo === 'order-review' ? 'revision' as const : 'ic-due-diligence' as const;
        const request={projectId:project.id,initialInput:choice.topic,evidenceEntryIds:[],
            benchmark:{scenario,connectionId:connection.id},sessionSource:{...source,keys:[]}};
        const {resolvedPlan,confirmDigest}=await this.workflows.preview({...request,operationId:randomUUID()});
        const roster=resolvedPlan.nodes.map((node,index)=>node.executor.nodeKind==='swarm_room'
            ? `${index+1}. ${node.executor.settings.title} · `+node.executor.settings.members.map(member=>`${member.displayName} (${member.modelId})`).join(', ')
            : `${index+1}. ${node.nodeId}`);
        return {source,project,request,confirmDigest,roster,title:resolvedPlan.title,mode:'chain',demoBudget:resolvedPlan.policy.rootTokenBudget};
    }

    private async stages(groupIds: string[], projectId: string): Promise<{stages: RoomChainStageDraft[]; rootTokenBudget: number}> {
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

    async repreview(record: PendingConfirmationRecord, overrides: {projectId: string; rootTokenBudget?: number; groupIds?: readonly string[]}) {
        const previous = record.params.swarm as SwarmParams;
        const source = previous.source ?? previous.request.sessionSource;
        if (!source || source.sessionId !== record.sessionId)
            throw new FSError('ECONFLICT', 'Swarm proposal source changed');
        if (!previous.request.playbook) throw new FSError('EINVAL','Re-propose the demo from its management session');
        const previousGroups = previous.request.playbook.stages.map(stage => stage.source.id);
        const groupIds = overrides.groupIds ? validateGroupIds(previous.mode, overrides.groupIds) : previousGroups;
        const budgetOverride = overrides.rootTokenBudget !== undefined
            ? validateBudget(overrides.rootTokenBudget)
            : (overrides.groupIds ? undefined : previous.request.playbook.policy.rootTokenBudget);
        return this.preview({title: previous.title, mode: previous.mode, topic: previous.request.initialInput!, groupIds},
            source.sessionId, source.branch, overrides.projectId, budgetOverride);
    }

    target(preview: SwarmParams): ResourceRef {
        return {kind: 'project', scope: `user:${this.actorId}`, id: preview.request.projectId, revision: preview.project?.revision};
    }

    action(scope: string): SuperadminManagedAction {
        return {id: 'swarm.create',
            inspect: async target => {
                if (target.scope !== scope || target.kind !== 'project')
                    throw new FSError('EACCES', 'Project belongs to another user scope');
                const project = await this.project(target.id);
                if (target.revision !== undefined && target.revision !== project.revision)
                    throw new FSError('ECONFLICT', 'Project binding changed; preview again');
                return {revision: target.revision ?? target.id, title: project.name};
            },
            apply: (record, item) => this.start(record, item),
            reconcile: (_record, item) => this.reconcile(item),
        };
    }

    private async start(record: PendingConfirmationRecord, item: SuperadminBatchItemRecord): Promise<SuperadminBatchItemRecord> {
        const {request, confirmDigest} = record.params.swarm as SwarmParams;
        if (request.projectId !== item.target.id) throw new FSError('ECONFLICT', 'Swarm project changed');
        const id = item.operationId;
        await this.workflows.change({...request, operationId: id, runId: id, branchId: id, kind: 'start', confirmDigest});
        return swarmReceipt(item);
    }

    private async reconcile(item: SuperadminBatchItemRecord): Promise<SuperadminBatchItemRecord | undefined> {
        const id = item.operationId;
        try {
            await this.workflows.readBranch({projectId: item.target.id, runId: id, branchId: id, operationId: randomUUID()});
            return swarmReceipt(item);
        } catch (error) {
            if ((error as {code?: string}).code === 'WORKFLOW_BRANCH_SCOPE') return undefined;
            throw error;
        }
    }
}

function validateBudget(value?: number): number | undefined {
    if (value === undefined) return undefined;
    if (!Number.isInteger(value) || value < 1_000 || value > 2_000_000)
        throw new FSError('EINVAL', 'Root token budget must be an integer between 1,000 and 2,000,000');
    return value;
}

function validateGroupIds(mode: 'discussion' | 'chain', groupIds: readonly string[]): string[] {
    const cleaned = groupIds.map(id => (typeof id === 'string' ? id.trim() : '')).filter(Boolean);
    const min = mode === 'discussion' ? 1 : 2;
    const max = mode === 'discussion' ? 1 : 8;
    if (cleaned.length !== groupIds.length || cleaned.length < min || cleaned.length > max)
        throw new FSError('EINVAL', mode === 'discussion' ? 'Discussion requires exactly one group' : 'Orchestration requires 2 to 8 groups');
    return cleaned;
}

function swarmReceipt(item: SuperadminBatchItemRecord): SuperadminBatchItemRecord {
    return {...item, status: 'succeeded', runId: item.operationId, resultUrl: workbenchHash(roomPath(item.target.id, item.operationId))};
}
