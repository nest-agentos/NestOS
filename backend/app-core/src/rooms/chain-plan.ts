import {DISCUSSION_BUILTINS} from '@nestos/app-contracts';
import type {LocalApplicationServices, RoomChainConfirmation, RoomChainPlan, RoomChainScope,
    RoomChainStageDraft, RoomChainStagePlan, RoomMember, RoomSettings, RoomTarget} from '@nestos/app-contracts/services';
import {chainUUID, digestText} from './chain-store';
import {discussionGroups} from './discussion-groups';
import {fail, normalizeSettings, roomModelUnavailable} from './rules';
import {RoomStore} from './store';
import {listTargets} from './targets';

type Services = Pick<LocalApplicationServices, 'vfs' | 'projects' | 'agentService'>;

export async function confirmRoomChain(services: Services, scope: RoomChainScope, plan: RoomChainPlan): Promise<RoomChainConfirmation> {
    if (!plan || typeof plan.title !== 'string' || !plan.title.trim() || plan.title.length > 160
        || typeof plan.input !== 'string' || !plan.input.trim() || plan.input.length > 120_000
        || !Array.isArray(plan.stages) || plan.stages.length < 2 || plan.stages.length > 8) return fail('ROOM_CHAIN_INVALID');
    const stages=await resolveChainStages(services,scope,plan.stages,undefined,undefined,true);
    return {stages, digest: digestText(JSON.stringify([scope.projectId, plan.title.trim(), digestText(plan.input), stages]))};
}

export async function resolveChainStages(services:Services,scope:RoomChainScope,drafts:readonly RoomChainStageDraft[],
    catalog?:RoomTarget[],store?:RoomStore,preserveLegacyOutputLimit=false) {
    const [fs,targets,saved] = await Promise.all([services.vfs.openFileSystem('/'), catalog ?? listTargets(services,scope.projectId,true),
        drafts.some(stage => stage?.source?.kind === 'group' || stage?.source?.kind === 'template')
            ? discussionGroups(services.vfs, {kind: 'catalog', operationId: scope.operationId}) : undefined]);
    const groups = saved?.kind === 'catalog' ? saved.entries : [];
    const rooms = store ?? new RoomStore(fs);
    return Promise.all(drafts.map(async (stage): Promise<RoomChainStagePlan> => {
        if (!stage?.source) return fail('ROOM_CHAIN_INVALID');
        const fallback = targets.find(row => row.kind === 'connection' && row.id === stage.connectionId)
            ?? (!stage.connectionId ? targets.find(row => row.kind === 'connection' && row.isDefault)
                ?? targets.find(row => row.kind === 'connection') : undefined);
        const source = await stageSettings(stage, scope, rooms, groups, fallback);
        // Linear runs already confirmed with this field must retain their digest.
        const settings = normalizeSettings({...source, members: stage.members ?? source.members}, preserveLegacyOutputLimit);
        const pinned = settings.members.map(member => pinRoomChainMember(member, targets));
        return {title: settings.title, settings: {...settings, members: pinned.map(item => item.member)},
            checkpoint: stage.checkpoint === true, targets: pinned.map(item => item.display)};
    }));
}


async function stageSettings({source, members}: RoomChainStageDraft, scope: RoomChainScope, rooms: RoomStore,
    groups: Extract<Awaited<ReturnType<typeof discussionGroups>>, {kind: 'catalog'}>['entries'], fallback?: RoomTarget): Promise<RoomSettings> {
    if (source.kind === 'room' && chainUUID.test(source.id)) {
        const room = await rooms.read({...scope, roomId: source.id});
        if (room.archive || room.chainId && room.lifecycleMode!=='interactive') return fail('ROOM_CHAIN_ROOM_UNAVAILABLE');
        return room.settings;
    }
    if (source.kind === 'group') {
        const saved = groups.find(group => group.id === source.id && group.revision === source.revision);
        if (!saved?.group) return fail('ROOM_CHAIN_GROUP_CHANGED');
        const {name, settings, roles} = saved.group;
        if (members) return {...settings, title: name, members};
        if (!fallback) return fail('ROOM_TARGET_UNAVAILABLE');
        return {...settings, title: name, members: roles.map(role => ({...role, target: {kind: fallback.kind, id: fallback.id}}))};
    }
    if (source.kind === 'template' && (DISCUSSION_BUILTINS as readonly string[]).includes(source.id)) {
        if (groups.some(group => group.id === source.id)) return fail('ROOM_CHAIN_GROUP_CHANGED');
        return source.settings;
    }
    return fail('ROOM_CHAIN_INVALID');
}

export function pinRoomChainMember(member: RoomMember, targets: RoomTarget[]) {
    const target = targets.find(row => row.kind === member.target.kind && row.id === member.target.id);
    const modelId = member.modelId ?? (member.tier && target?.tierModelIds?.[member.tier]) ?? target?.defaultModelId;
    if (!target || !modelId || roomModelUnavailable(target, modelId)) return fail('ROOM_CHAIN_MODEL_UNAVAILABLE');
    const model = target.models?.find(row => row.id === modelId);
    const reasoningEffort = member.reasoningEffort ?? (modelId === target.defaultModelId ? target.defaultReasoningEffort : undefined);
    return {member: {...member, modelId, reasoningEffort},
        display: {name: target.name, model: model?.label ?? modelId, providerId: target.providerId}};
}
