import type {DiscussionGroup, DiscussionGroupEntry, DiscussionRole, RunnableNode, SubPlanSpec, WorkflowBenchmark} from '@nestos/app-contracts/services';
import order from '../resources/swarm-benchmark/order-review.json';
import ic from '../resources/swarm-benchmark/ic-due-diligence.json';
import {fail} from '../rooms/rules';

const orderNames: Record<keyof typeof order.groups, string> = {
    Swarm_Evidence: '取证', Swarm_Architect: '方案设计', Swarm_Critic: '红队评审', Swarm_Synthesizer: '决策汇总',
};
const icNames: Record<keyof typeof ic.groups, string> = {
    Swarm_Fin_Audit: '财务法证', Swarm_Legal_DD: '法务合同', Swarm_Tech_DD: '技术尽调',
    Reducer_CrossCheck: '交叉核验', Swarm_Deal_Structuring: '交易结构', Swarm_IC_RedTeam: '投委会红队',
    Swarm_IC_Memo: '投委会备忘录',
};
export function demoGroupId(demo: 'order' | 'ic', nodeId: string): string {
    return 'demo-' + demo + '-' + nodeId.toLowerCase().replaceAll('_', '-');
}

function preset(demo: 'order' | 'ic', nodeId: string, name: string, roles: DiscussionRole[], rules: string) {
    const group: DiscussionGroup = {name, roles, settings: {rules, maxTurns: 4, tokenBudget: 32_000,
        conclusionPolicy: 'moderator-only', speakingMode: demo === 'ic' ? 'parallel' : 'round-robin'}};
    return {id: demoGroupId(demo, nodeId), group};
}

export const orderDemoGroups = Object.entries(order.groups).map(([id, source]) => preset('order', id,
    '防超卖 · ' + orderNames[id as keyof typeof orderNames], [...source.roles]
        .sort((a, b) => Number(a.role === 'moderator') - Number(b.role === 'moderator')).map(role => ({...role, tier: 'fast',
        temperature: 0.2, role: role.role === 'moderator' ? 'moderator' : 'participant'})), order.task + ' ' + order.constraint));

export const icDemoGroups = Object.entries(ic.groups).map(([id, source]) => preset('ic', id,
    '星云智造 · ' + icNames[id as keyof typeof icNames], source.roles.map((displayName, index) => ({
        alias: index ? 'specialist-' + index : 'lead', displayName, role: index ? 'participant' : 'moderator',
        tier: 'fast', temperature: 0.2, instructions: source.instructions,
    })), source.instructions));

export function bindDemoDiscussionGroups(plan: SubPlanSpec, request: WorkflowBenchmark, entries: DiscussionGroupEntry[]): SubPlanSpec {
    const demo = request.scenario === 'ic-due-diligence' ? 'ic' : 'order';
    const groups = new Map(entries.map(({id, group}) => [id, group]));
    const required = demo === 'ic' ? icDemoGroups : orderDemoGroups;
    if (required.some(({id}) => !groups.get(id))) return fail(demo === 'ic' ? 'IC_DEMO_RESTORE_REQUIRED' : 'BENCHMARK_RESTORE_REQUIRED');
    return {...plan, nodes: plan.nodes.map(node => bindDemoNode(node, nodeId => groups.get(demoGroupId(demo, nodeId)), request))};
}

function bindDemoNode(node: RunnableNode, groupFor: (nodeId: string) => DiscussionGroup | null | undefined,
    request: WorkflowBenchmark): RunnableNode {
    const executor = node.executor;
    if (executor.nodeKind !== 'swarm_room') return node;
    const group = groupFor(node.nodeId);
    const proposalOptions = executor.proposalOptions?.map(option => ({...option,
        plan: {...option.plan, nodes: option.plan.nodes.map(child => bindDemoNode(child, groupFor, request))}}));
    if (!group) return proposalOptions ? {...node, executor: {...executor, proposalOptions}} : node;
    const members = group.roles.map(role => {
        const original = executor.settings.members.find(member => member.alias === role.alias);
        return {...original, ...role, target: original?.target ?? {kind: 'connection' as const, id: request.connectionId},
            modelId: original?.modelId ?? request.modelId};
    });
    const rules = [executor.settings.rules, group.settings.rules].filter(Boolean).join('\n');
    const settings = {...executor.settings, ...group.settings, rules, title: group.name, members};
    if (request.scenario === 'ic-due-diligence' && settings.speakingMode === 'parallel') {
        const participants = members.filter(member => member.role === 'participant').length;
        settings.maxTurns = Math.max(1, participants || members.length);
    }
    return {...node, executor: {...executor, proposalOptions,
        settings}};
}
