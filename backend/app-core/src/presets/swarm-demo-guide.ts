import type {IFileSystem} from '@nestos/vfs-core';
import ic from '../resources/swarm-benchmark/ic-due-diligence.json';
import {icDemoGroups, orderDemoGroups} from './swarm-demo-groups';
import {writeMissingStudyFile} from './study-files';

const name = 'demo/蜂群编排.md';
export const swarmGuidePath = '/' + name;
const section = (id: string, markdown: string) => ({marker: '<!-- nestos:' + id + ' -->', markdown});
const roster = (groups: typeof orderDemoGroups) => groups.map(({group}) =>
    '- **' + group.name + '**：' + group.roles.map(role => (role.displayName ?? role.alias) +
        (role.role === 'moderator' ? '（主持）' : '')).join('、')).join('\n');
const icPrompt = section('swarm-demo-ic', ic.guide.replace(/^# /, '## '));
const icRoles = section('swarm-demo-ic-roles', '### 星云智造角色与流程\n\n以下是出厂角色，实际成员和模型以确认卡为准。\n\n' + roster(icDemoGroups) +
    '\n\n财务、法务、技术并行 → 原始证据门禁 → 交叉核验 → 人工检查点 → 交易结构 ↔ 投委会红队 → 投委会备忘录。');
const order = section('swarm-demo-order', [
    '## 大促防超卖',
    '在「设置 → 系统恢复」恢复「多蜂群演示 · 大促防超卖」，从盾牌进入总管会话并发送下面这一段。',
    '> 请创建「大促防超卖」蜂群编排演示，使用系统恢复的四个讨论组和内置的订单、库存、支付代码及大促日志。先取证，再比较库存扣减、下单幂等和支付回调重放的改造方案，由红队评审，最多评估两轮。证据门禁通过后汇总决策，目标两周内交付。请先给我确认卡。',
    '### 防超卖角色与流程',
    '以下是出厂角色。取证核对原始代码和日志，方案组评估改造路径，红队检查故障与重放，决策组汇总交付条件。',
    roster(orderDemoGroups),
    '取证 → 方案设计 ↔ 红队评审 → 引用门禁 → 决策汇总。审批前在确认卡核对讨论成员、模型和总预算。',
].join('\n\n'));

const sections = [icPrompt, icRoles, order];
const render = (part: typeof order) => part.marker + '\n' + part.markdown.trim();
const pending = (text: string) => sections.filter(part => !text.includes(part.marker) &&
    !(part === icPrompt && text.includes('> 请创建「星云智造 AI 投委会尽职调查战情室」')));

const writes = new WeakMap<IFileSystem, Promise<boolean>>();
export function restoreSwarmGuide(notes: IFileSystem): Promise<boolean> {
    const restore = (writes.get(notes) ?? Promise.resolve(false)).catch(() => false).then(() => updateGuide(notes));
    writes.set(notes, restore);
    return restore.finally(() => {if (writes.get(notes) === restore) writes.delete(notes);});
}

async function updateGuide(notes: IFileSystem): Promise<boolean> {
    const content = '# 蜂群编排演示\n\n' + sections.map(render).join('\n\n') + '\n';
    if (await writeMissingStudyFile(notes, {name, content})) return true;
    let revision: string | undefined;
    const existing = String(await notes.driver.readContent(swarmGuidePath, {encoding: 'utf-8', onRevision: value => {revision = value;}}));
    const additions = pending(existing).map(render);
    if (!additions.length) return false;
    const suffix = '\n\n' + additions.join('\n\n') + '\n';
    if (revision) await notes.driver.writeContent(swarmGuidePath, existing + suffix, {ifRevision: revision});
    else await notes.driver.writeContent(swarmGuidePath, suffix, {mode: 'append'});
    return true;
}
