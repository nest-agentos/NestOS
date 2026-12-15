// @vitest-environment jsdom
import {expect, it, vi} from 'vitest';
import {setLocale} from '@nestos/common';
import type {PendingConfirmationRecord, SuperadminPort} from '@nestos/app-contracts/superadmin';
import {bindConfirmationCards, renderConfirmationCard} from '../src/superadmin/ConfirmationCard';

function makeRecord(overrides?: Partial<PendingConfirmationRecord>): PendingConfirmationRecord {
    return {
        requestId: 'req-1',
        operationId: 'op-1',
        sessionId: 'sess-1',
        initiatorId: 'user-1',
        action: 'swarm.create',
        status: 'pending',
        isBatch: false,
        summary: '架构评审',
        impact: 'Create swarm',
        digest: 'digest-1',
        authorizationRevision: 1,
        createdAt: Date.now(),
        expiresAt: Date.now() + 600_000,
        items: [{
            index: 0,
            operationId: 'op-1',
            status: 'pending',
            target: {kind: 'project', scope: 'user:1', id: 'root'},
            targetTitle: '总管',
        }],
        params: {
            swarm: {
                mode: 'chain',
                roster: [
                    '1. 调研组 · 主持人 (sonnet), 分析师 (opus)',
                    '2. 评审组 · 审查员 (opus)',
                ],
                request: {
                    projectId: 'root',
                    initialInput: '请对比两种存储方案的并发一致性。',
                    playbook: {
                        stages: [{source: {id: 'research'}}, {source: {id: 'review'}}],
                        policy: {rootTokenBudget: 64_000},
                    },
                },
            },
        },
        ...overrides,
    };
}

it('renders readable swarm confirmation cards and adjusts project, groups, and root token budget', async () => {
    setLocale('zh-CN');
    let current = makeRecord();
    const host = document.createElement('div');
    document.body.append(host);
    const repreviewSwarmProject = vi.fn(async req => {
        current = makeRecord({
            digest: 'digest-2',
            items: [{...current.items[0]!, target: {kind: 'project', scope: 'user:1', id: req.projectId}, targetTitle: '项目 X1'}],
            params: {
                swarm: {
                    mode: 'chain',
                    roster: ['1. 评审组 · 审查员 (opus)', '2. 辩论组 · 反方 (sonnet)'],
                    request: {
                        projectId: req.projectId,
                        initialInput: '请对比两种存储方案的并发一致性。',
                        playbook: {
                            stages: (req.groupIds ?? []).map(id => ({source: {id}})),
                            policy: {rootTokenBudget: req.rootTokenBudget ?? 64_000},
                        },
                    },
                },
            },
        });
        return current;
    });
    const superadmin = {
        listSwarmProjects: vi.fn(async () => [{id: 'root', name: '总管'}, {id: 'x1', name: '项目 X1'}]),
        listSwarmGroups: vi.fn(async () => [
            {id: 'research', name: '调研组', tokenBudget: 32_000},
            {id: 'review', name: '评审组', tokenBudget: 48_000},
            {id: 'debate', name: '辩论组', tokenBudget: 32_000},
        ]),
        repreviewSwarmProject,
    } as unknown as SuperadminPort;
    const render = () => { host.innerHTML = renderConfirmationCard(current, true); };
    render();
    const unbind = bindConfirmationCards(host, {
        superadmin,
        getRecord: () => current,
        onChanged: next => { current = next; render(); },
    });
    try {
        expect(host.querySelector('.superadmin-swarm__pill--mode')?.textContent).toBe('多阶段编排');
        expect(host.querySelectorAll('.superadmin-swarm__stage')).toHaveLength(2);
        expect(host.querySelectorAll('.superadmin-swarm__member')).toHaveLength(3);
        expect(host.querySelector('.superadmin-swarm__topic-body')?.textContent).toContain('并发一致性');

        const adjustBtn = host.querySelector<HTMLButtonElement>('[data-confirm-swarm-project]')!;
        expect(adjustBtn.textContent).toBe('调整参数');
        adjustBtn.click();

        await vi.waitFor(() => expect(document.querySelector('.superadmin-swarm-form')).not.toBeNull());
        const form = document.querySelector<HTMLElement>('.superadmin-swarm-form')!;
        const projectSelect = form.querySelector<HTMLSelectElement>('select[name=projectId]')!;
        projectSelect.value = 'x1';
        const groupSelects = form.querySelectorAll<HTMLSelectElement>('select[name=groupId]');
        expect(groupSelects).toHaveLength(2);
        groupSelects[0]!.value = 'review';
        groupSelects[0]!.dispatchEvent(new Event('change'));
        groupSelects[1]!.value = 'debate';
        groupSelects[1]!.dispatchEvent(new Event('change'));
        const budgetInput = form.querySelector<HTMLInputElement>('input[name=rootTokenBudget]')!;
        expect(budgetInput.value).toBe('80000');

        form.querySelector<HTMLButtonElement>('[data-budget-preset="128000"]')!.click();
        expect(budgetInput.value).toBe('128000');

        const confirmBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === '重新核对成员')!;
        confirmBtn.click();

        await vi.waitFor(() => expect(repreviewSwarmProject).toHaveBeenCalledWith({
            requestId: 'req-1',
            expectedDigest: 'digest-1',
            projectId: 'x1',
            rootTokenBudget: 128_000,
            groupIds: ['review', 'debate'],
        }));
        expect(host.textContent).toContain('项目 X1');
        expect(host.textContent).toContain('128,000');
    } finally {
        unbind();
        host.remove();
        document.querySelectorAll('.mm-modal-overlay, dialog').forEach(node => node.remove());
    }
});

it('shows the exact Gmail proposal as text, with no approval on a stale or incomplete preview', () => {
    setLocale('zh-CN');
    const record = makeRecord({action:'mail.google',params:{}});
    const container = document.createElement('div');
    container.innerHTML = renderConfirmationCard(record);
    expect(container.querySelector('[data-confirm-approve]')).toBeNull();
    record.items[0].mailPreview = {account:'me@example.org',action:'send',to:'friend@example.org',
        subject:'<img src=x>',body:'<script>alert(1)</script>\nNext'};
    container.innerHTML = renderConfirmationCard(record);
    expect(container.querySelector('script, img')).toBeNull();
    expect(container.textContent).toContain('friend@example.org');
    expect(container.textContent).toContain('<img src=x>');
    expect(container.querySelector('pre')?.textContent).toBe(record.items[0].mailPreview.body);
    expect(container.querySelector('[data-confirm-approve]')).toBeTruthy();
    container.innerHTML = renderConfirmationCard({...record,status:'expired'});
    expect(container.querySelector('[data-confirm-approve], [data-confirm-repreview]')).toBeNull();
});

it('shows frozen Gmail trash targets and rejects missing previews',()=>{
    const record=makeRecord({action:'mail.google',isBatch:true,params:{}});
    record.items=Array.from({length:50},(_,index)=>({...record.items[0],index,targetTitle:'<img src=x> '+index,
        mailPreview:{account:'me@example.org',action:'trash' as const}}));
    const container=document.createElement('div');
    container.innerHTML=renderConfirmationCard(record);
    expect(container.querySelectorAll('details li')).toHaveLength(50);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('[data-confirm-approve]')).toBeTruthy();
    delete record.items[25].mailPreview;
    container.innerHTML=renderConfirmationCard(record);
    expect(container.querySelector('[data-confirm-approve]')).toBeNull();
});

it.each(['mail.google', 'mail.delete'] as const)('labels the external client and target account for %s without interpreting markup', async action => {
    await setLocale('zh-CN');
    const clientId = 'desktop<img src=x>', account = 'me<script>@example.org';
    const record = makeRecord({action, initiatorId: 'alice', isBatch: true, params: {mcpDelegation: {clientId}}});
    if (action === 'mail.google') record.items[0].mailPreview = {action: 'trash', account};
    const root = document.createElement('div');
    root.innerHTML = renderConfirmationCard(record);
    const notice = root.querySelector('.superadmin__confirm-delegation')!;
    expect(notice.textContent).toContain('外部 MCP 客户端');
    expect(notice.textContent).toContain('客户端名称');
    expect(notice.textContent).toContain(clientId);
    expect(notice.textContent).toContain('目标账号');
    expect(notice.textContent).toContain(action === 'mail.google' ? account : 'alice');
    expect(root.querySelector('img,script')).toBeNull();
    root.innerHTML = renderConfirmationCard({...record, params: {}});
    expect(root.querySelector('.superadmin__confirm-delegation')).toBeNull();
});
