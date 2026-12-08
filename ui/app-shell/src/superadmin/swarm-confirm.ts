import {escapeHTML, t} from '@nestos/common';
import {Modal} from '@nestos/ui-common';
import type {
    PendingConfirmationRecord,
    SuperadminPort,
    SuperadminSwarmGroup,
    SuperadminSwarmProject,
} from '@nestos/app-contracts/superadmin';

interface SwarmRecordData {
    mode?: 'discussion' | 'chain';
    demoBudget?:number;
    roster?: string[];
    request?: {
        initialInput?: string;
        playbook?: {
            stages?: Array<{source: {id: string}}>;
            policy?: {rootTokenBudget?: number};
        };
    };
}

const BUDGET_PRESETS = [32_000, 64_000, 128_000, 256_000] as const;

/** Renders a readable, structured summary for a swarm.create confirmation card. */
export function renderSwarmConfirmationBody(record: PendingConfirmationRecord): string {
    const swarm = (record.params.swarm ?? {}) as SwarmRecordData;
    const item = record.items[0];
    const project = item?.target.id === 'root' ? t('superadmin.title') : (item?.targetTitle ?? item?.target.id ?? '');
    const modeLabel = swarm.mode === 'chain' ? t('superadmin.confirm.swarmModeChain') : t('superadmin.confirm.swarmModeDiscussion');
    const tokens = swarm.demoBudget ?? swarm.request?.playbook?.policy?.rootTokenBudget;
    const stages = (swarm.roster ?? []).map((line, index) => renderStageCard(line, index + 1)).join('');
    const topic = swarm.request?.initialInput?.trim();
    return `<div class="superadmin-swarm">
        <div class="superadmin-swarm__summary">
            <span class="superadmin-swarm__pill superadmin-swarm__pill--mode">${escapeHTML(modeLabel)}</span>
            <span class="superadmin-swarm__pill"><strong>${escapeHTML(t('superadmin.confirm.swarmProject'))}</strong> ${escapeHTML(project)}</span>
            ${tokens !== undefined ? `<span class="superadmin-swarm__pill"><strong>${escapeHTML(t('room.workflow.policy.rootTokenBudget'))}</strong> ${escapeHTML(tokens.toLocaleString())}</span>` : ''}
        </div>
        ${stages ? `<ol class="superadmin-swarm__stages">${stages}</ol>` : ''}
        ${topic ? renderTopicPreview(topic) : ''}
    </div>`;
}

function renderStageCard(line: string, index: number): string {
    const stripped = line.replace(/^\d+\.\s*/, '');
    const split = stripped.indexOf(' · ');
    const stageTitle = split >= 0 ? stripped.slice(0, split) : stripped;
    const membersRaw = split >= 0 ? stripped.slice(split + 3).split(/,\s*/).filter(Boolean) : [];
    const members = membersRaw.map(member => `<li class="superadmin-swarm__member">${escapeHTML(member)}</li>`).join('');
    return `<li class="superadmin-swarm__stage">
        <div class="superadmin-swarm__stage-head">
            <span class="superadmin-swarm__stage-index">${escapeHTML(t('room.chain.stage', {number: index}))}</span>
            <strong class="superadmin-swarm__stage-title">${escapeHTML(stageTitle)}</strong>
        </div>
        ${members ? `<ul class="superadmin-swarm__members">${members}</ul>` : ''}
    </li>`;
}

function renderTopicPreview(topic: string): string {
    return `<details class="superadmin-swarm__topic">
        <summary>${escapeHTML(t('room.chain.input'))} · ${escapeHTML(String(topic.length))}</summary>
        <div class="superadmin-swarm__topic-body">${escapeHTML(topic)}</div>
    </details>`;
}

/** Opens the swarm parameter adjustment modal (project, root token budget, and discussion groups). */
export async function openSwarmAdjustModal(
    record: PendingConfirmationRecord,
    port: SuperadminPort,
    onChanged: (next: PendingConfirmationRecord) => void,
    anchor: HTMLElement,
): Promise<void> {
    const [projects, groups] = await Promise.all([
        port.listSwarmProjects?.(),
        port.listSwarmGroups?.().catch(() => undefined),
    ]);
    if (!anchor.isConnected || anchor.closest('[hidden], [inert]')) return;
    if (!projects?.length || !port.repreviewSwarmProject) throw new Error(t('superadmin.confirm.noSwarmProjects'));
    const swarm = (record.params.swarm ?? {}) as SwarmRecordData;
    const mode = swarm.mode === 'chain' ? 'chain' : 'discussion';
    const currentGroups = (swarm.request?.playbook?.stages ?? []).map(stage => stage.source.id);
    const currentBudget = swarm.request?.playbook?.policy?.rootTokenBudget ?? 32_000;
    const state = {
        groupIds: currentGroups.length ? [...currentGroups] : (groups?.[0] ? [groups[0].id] : []),
        manualBudget: false,
    };
    const form = buildAdjustForm(projects, record.items[0]?.target.id ?? 'root', currentBudget, mode, groups);
    const modal = new Modal(t('superadmin.confirm.adjustSwarm'), form, {
        confirmText: t('room.chain.recheck'),
        cancelText: t('action.cancel'),
        closeLabel: t('action.close'),
        onConfirm: async element => {
            const projectId = element.querySelector<HTMLSelectElement>('select[name=projectId]')!.value;
            const budgetInput = element.querySelector<HTMLInputElement>('input[name=rootTokenBudget]')!;
            const parsedBudget = Number.parseInt(budgetInput.value, 10);
            const rootTokenBudget = Number.isFinite(parsedBudget) ? parsedBudget : undefined;
            const groupIds = groups?.length ? readSelectedGroups(element) : undefined;
            const {requestId, digest: expectedDigest} = record;
            onChanged(await port.repreviewSwarmProject!({requestId, expectedDigest, projectId, rootTokenBudget, groupIds}));
        },
    });
    modal.show();
    const root = document.querySelector<HTMLElement>('.superadmin-swarm-form');
    if (root) bindAdjustForm(root, mode, groups ?? [], state);
}

function buildAdjustForm(
    projects: readonly SuperadminSwarmProject[],
    currentProject: string,
    currentBudget: number,
    mode: 'discussion' | 'chain',
    groups?: readonly SuperadminSwarmGroup[],
): string {
    const projectOptions = projects.map(({id, name}) =>
        `<option value="${escapeHTML(id)}"${id === currentProject ? ' selected' : ''}>${escapeHTML(id === 'root' ? t('superadmin.title') : name)}</option>`).join('');
    const presets = BUDGET_PRESETS.map(val =>
        `<button type="button" class="superadmin__btn superadmin-swarm-form__preset" data-budget-preset="${val}">${val / 1000}k</button>`).join('');
    return `<form class="superadmin__decision-fields superadmin-swarm-form">
        <label class="superadmin-swarm-form__field">
            <span>${escapeHTML(t('superadmin.confirm.swarmProject'))}</span>
            <select class="superadmin__select" name="projectId">${projectOptions}</select>
        </label>
        ${groups?.length ? `<div class="superadmin-swarm-form__field">
            <span>${escapeHTML(t('superadmin.confirm.swarmGroups'))}</span>
            <div class="superadmin-swarm-form__groups" data-swarm-groups></div>
            ${mode === 'chain' ? `<button type="button" class="superadmin__btn" data-swarm-add-stage>${escapeHTML(t('room.chain.add'))}</button>` : ''}
        </div>` : ''}
        <label class="superadmin-swarm-form__field">
            <span>${escapeHTML(t('room.workflow.policy.rootTokenBudget'))}</span>
            <input class="superadmin__input" type="number" name="rootTokenBudget" min="1000" max="2000000" step="1000" required value="${escapeHTML(String(currentBudget))}">
            <div class="superadmin-swarm-form__presets">
                ${presets}
                ${groups?.length ? `<button type="button" class="superadmin__btn superadmin-swarm-form__preset" data-budget-default>${escapeHTML(t('superadmin.confirm.swarmBudgetDefault'))}</button>` : ''}
            </div>
            <small class="superadmin-swarm-form__hint">${escapeHTML(t('superadmin.confirm.swarmBudgetHint'))}</small>
        </label>
    </form>`;
}

function bindAdjustForm(
    form: HTMLElement,
    mode: 'discussion' | 'chain',
    groups: readonly SuperadminSwarmGroup[],
    state: {groupIds: string[]; manualBudget: boolean},
): void {
    const budgetInput = form.querySelector<HTMLInputElement>('input[name=rootTokenBudget]');
    const groupHost = form.querySelector<HTMLElement>('[data-swarm-groups]');
    const addButton = form.querySelector<HTMLButtonElement>('[data-swarm-add-stage]');
    const sumDefaultBudget = () => state.groupIds.reduce((sum, id) => sum + (groups.find(g => g.id === id)?.tokenBudget ?? 32_000), 0);
    const syncBudget = () => {
        if (budgetInput && !state.manualBudget && groups.length) budgetInput.value = String(sumDefaultBudget());
    };
    const renderGroups = () => {
        if (!groupHost || !groups.length) return;
        groupHost.replaceChildren(...state.groupIds.map((groupId, index) => createGroupRow(groupId, index, mode, groups, state, () => {
            renderGroups();
            syncBudget();
        })));
        if (addButton) addButton.disabled = state.groupIds.length >= 8;
    };
    renderGroups();
    budgetInput?.addEventListener('input', () => { state.manualBudget = true; });
    addButton?.addEventListener('click', () => {
        if (state.groupIds.length >= 8 || !groups.length) return;
        state.groupIds.push(groups[0]!.id);
        renderGroups();
        syncBudget();
    });
    form.addEventListener('click', event => {
        const target = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('button');
        if (!target || !budgetInput) return;
        if (target.dataset.budgetPreset) {
            state.manualBudget = true;
            budgetInput.value = target.dataset.budgetPreset;
        } else if (target.hasAttribute('data-budget-default')) {
            state.manualBudget = false;
            budgetInput.value = String(sumDefaultBudget());
        }
    });
}

function createGroupRow(
    selectedId: string,
    index: number,
    mode: 'discussion' | 'chain',
    groups: readonly SuperadminSwarmGroup[],
    state: {groupIds: string[]},
    onChange: () => void,
): HTMLDivElement {
    const row = document.createElement('div');
    row.className = 'superadmin-swarm-form__group-row';
    if (mode === 'chain') {
        const badge = document.createElement('span');
        badge.className = 'superadmin-swarm__stage-index';
        badge.textContent = t('room.chain.stage', {number: index + 1});
        row.append(badge);
    }
    const select = document.createElement('select');
    select.className = 'superadmin__select';
    select.name = 'groupId';
    for (const group of groups) {
        const label = group.tokenBudget ? `${group.name} (${Math.round(group.tokenBudget / 1000)}k)` : group.name;
        select.append(new Option(label, group.id));
    }
    select.value = groups.some(g => g.id === selectedId) ? selectedId : (groups[0]?.id ?? '');
    state.groupIds[index] = select.value;
    select.addEventListener('change', () => {
        state.groupIds[index] = select.value;
        onChange();
    });
    row.append(select);
    if (mode === 'chain') row.append(createStageControls(index, state, onChange));
    return row;
}

function createStageControls(index: number, state: {groupIds: string[]}, onChange: () => void): HTMLDivElement {
    const tools = document.createElement('div');
    tools.className = 'superadmin-swarm-form__stage-tools';
    const move = (delta: number, labelKey: Parameters<typeof t>[0], disabled: boolean) => {
        const btn = document.createElement('button');
        btn.type = 'button'; btn.className = 'superadmin__btn'; btn.textContent = t(labelKey); btn.disabled = disabled;
        btn.addEventListener('click', () => {
            const target = index + delta;
            [state.groupIds[index], state.groupIds[target]] = [state.groupIds[target]!, state.groupIds[index]!];
            onChange();
        });
        return btn;
    };
    const remove = document.createElement('button');
    remove.type = 'button'; remove.className = 'superadmin__btn'; remove.textContent = t('room.chain.remove');
    remove.disabled = state.groupIds.length <= 2;
    remove.addEventListener('click', () => { state.groupIds.splice(index, 1); onChange(); });
    tools.append(
        move(-1, 'superadmin.confirm.swarmMoveUp', index === 0),
        move(1, 'superadmin.confirm.swarmMoveDown', index === state.groupIds.length - 1),
        remove,
    );
    return tools;
}

function readSelectedGroups(root: HTMLElement): string[] {
    return [...root.querySelectorAll<HTMLSelectElement>('select[name=groupId]')].map(select => select.value).filter(Boolean);
}
