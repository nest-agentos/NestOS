import type { IAgentConfigService, AgentDefinition } from '@nestos/kernel-adapters/contracts';
import type { ContextMenuConfig, MenuItem } from '@nestos/ui-common-adapter';
import type { IFileSystem } from '@nestos/vfs-core';
import { createModuleLogger, escapeHTML, escapeAttr, randomUUID, t } from '@nestos/common';

interface NodeItem {
    id: string;
    type: 'file' | 'directory';
    metadata: {
        title: string;
        custom: Record<string, unknown>;
    };
}

export interface AIContextMenuOptions {
    agentService: IAgentConfigService;
    engine: IFileSystem;
    /** @deprecated Kept for existing clients. Menu actions are selected by node type. */
    filesOnly?: boolean;
}

type MetadataKey = 'ai_defaultAgent' | 'ai_initialPrompt' | 'ai_systemPrompt';
const log = createModuleLogger('ai-context-menu');

/** Optional host extension exported from the chat and startup entries. */
export function createAIContextMenuConfig<TNode extends NodeItem>(
    {agentService, engine}: AIContextMenuOptions,
): ContextMenuConfig<TNode> {
    return {items(node, defaults) {
        const items: MenuItem<TNode>[] = [...defaults, {type: 'separator'}];
        const metadata = node.metadata.custom;
        if (node.type === 'directory') {
            const agent = metadata?.ai_defaultAgent as string | undefined;
            items.push({
                id: 'ai:setAgent', label: agent ? '🤖 默认 Agent（已设置）' : '🤖 设置默认 Agent...',
                onClick: () => showAgentDialog(node, agentService, engine, agent),
            }, {
                id: 'ai:setInitialPrompt', label: metadata?.ai_initialPrompt ? '💬 新建提示（已设置）' : '💬 设置新建提示...',
                onClick: () => showPromptDialog(node, engine, 'ai_initialPrompt'),
            });
        } else {
            items.push({
                id: 'ai:setSystemPrompt', label: metadata?.ai_systemPrompt ? '🔧 系统提示（已自定义）' : '🔧 自定义系统提示...',
                onClick: () => showPromptDialog(node, engine, 'ai_systemPrompt'),
            });
        }
        return items;
    }};
}

function agentRow(agent: Pick<AgentDefinition, 'id' | 'name' | 'description' | 'icon'>, selected: string): string {
    return `<div class="ai-cm-agent-item${agent.id === selected ? ' is-selected' : ''}" data-agent-id="${escapeAttr(agent.id)}">
        <div class="ai-cm-agent-item__icon">${escapeHTML(agent.icon || '🤖')}</div>
        <div class="ai-cm-agent-item__info">
            <div class="ai-cm-agent-item__name">${escapeHTML(agent.name)}</div>
            ${agent.description ? `<div class="ai-cm-agent-item__desc">${escapeHTML(agent.description)}</div>` : ''}
        </div>
        <span class="ai-cm-agent-item__check" aria-hidden="true">✓</span>
    </div>`;
}

async function showAgentDialog(node: NodeItem, service: IAgentConfigService, engine: IFileSystem, current?: string): Promise<void> {
    const agents = await service.getAgents().catch(() => []);
    const fallback = {id: 'default', name: t('chatInput.defaultAssistant'), description: t('chatInput.defaultAgentDescription')};
    let selected = current ?? fallback.id;
    const rows = [fallback, ...agents.filter(agent => agent.id !== fallback.id)].map(agent => agentRow(agent, selected));
    const dialog = mountDialog(node, engine, 'ai_defaultAgent', {
        title: '🤖 设置默认 Agent', subtitle: `「${node.metadata.title}」目录下新建的会话将自动使用此 Agent`,
        body: `<div class="ai-cm-agent-list">${rows.join('')}</div>
            ${current ? '<div class="ai-cm-clear-row"><button class="ai-cm-btn-link" data-action="clear">清除绑定</button></div>' : ''}`,
        confirm: t('action.confirm'), value: () => selected,
    });
    for (const row of dialog.querySelectorAll<HTMLElement>('.ai-cm-agent-item')) {
        row.addEventListener('click', () => {
            dialog.querySelector('.is-selected')?.classList.remove('is-selected');
            row.classList.add('is-selected');
            selected = row.dataset.agentId!;
        });
    }
}

const prompts = {
    ai_initialPrompt: {
        title: '💬 设置新建提示', placeholder: '输入新建会话时自动发送给 Agent 的第一条提示...', clear: '清除提示',
        subtitle: (name: string) => `「${name}」目录下新建的会话将自动发送此提示`,
        help: '💡 在此目录下新建会话时，此提示将作为第一条消息自动发送',
    },
    ai_systemPrompt: {
        title: '🔧 自定义系统提示', placeholder: 'You are a helpful assistant...', clear: '恢复 Agent 默认',
        subtitle: (name: string) => `为「${name}」单独设置 System Prompt，优先于 Agent 配置`,
        help: '💡 设置后此会话将使用此 System Prompt 替代 Agent 自身的配置。清除后恢复使用 Agent 的 System Prompt',
    },
};

function showPromptDialog(node: NodeItem, engine: IFileSystem, key: keyof typeof prompts): void {
    const copy = prompts[key], current = node.metadata.custom?.[key] as string | undefined;
    const dialog = mountDialog(node, engine, key, {
        title: copy.title, subtitle: copy.subtitle(node.metadata.title),
        body: `<textarea class="ai-cm-textarea" placeholder="${copy.placeholder}"></textarea>
            <p class="ai-cm-help">${copy.help}</p>`,
        confirm: t('action.save'), clear: current ? copy.clear : undefined,
        value: () => textarea.value.trim() || undefined,
    });
    const textarea = dialog.querySelector('textarea')!;
    textarea.value = current ?? '';
    if (key === 'ai_systemPrompt') textarea.style.minHeight = '160px';
    textarea.focus();
}

interface MetadataDialog {
    title: string;
    subtitle: string;
    body: string;
    confirm: string;
    clear?: string;
    value(): string | undefined;
}

function mountDialog(node: NodeItem, engine: IFileSystem, key: MetadataKey, options: MetadataDialog): HTMLElement {
    const overlay = document.createElement('div'), dialog = document.createElement('div');
    overlay.className = 'ai-cm-overlay';
    dialog.className = 'ai-cm-dialog';
    dialog.innerHTML = `
        <div class="ai-cm-dialog__header">
            <div class="ai-cm-dialog__title">${options.title}</div>
            <div class="ai-cm-dialog__subtitle">${escapeHTML(options.subtitle)}</div>
        </div>
        <div class="ai-cm-dialog__body">${options.body}<div role="alert"></div></div>
        <div class="ai-cm-dialog__footer">
            ${options.clear ? `<button class="ai-cm-btn ai-cm-btn--danger" data-action="clear">${options.clear}</button>` : ''}
            <button class="ai-cm-btn ai-cm-btn--secondary" data-action="cancel">${t('action.cancel')}</button>
            <button class="ai-cm-btn ai-cm-btn--primary" data-action="confirm">${options.confirm}</button>
        </div>`;
    overlay.addEventListener('click', event => {
        if (dialog.inert) return;
        const action = (event.target as HTMLElement).dataset.action;
        if (event.target === overlay || action === 'cancel') overlay.remove();
        else if (action === 'clear' || action === 'confirm') {
            void saveMetadata(overlay, dialog, engine, node.id, key, action === 'clear' ? undefined : options.value());
        }
    });
    overlay.append(dialog);
    document.body.append(overlay);
    return dialog;
}

async function saveMetadata(overlay: HTMLElement, dialog: HTMLElement, engine: IFileSystem, path: string, key: MetadataKey, value?: string) {
    const operationId = randomUUID(), started = performance.now();
    const fields = () => ({operationId, stage: 'metadata', durationMs: Math.round(performance.now() - started)});
    dialog.inert = true;
    try {
        await engine.driver.updateMetadata(path, {[key]: value});
        overlay.remove();
        log.debug('menu.save', {...fields(), result: 'success'});
    } catch (error) {
        const code = (error as {code?: unknown})?.code;
        log.warn('menu.save', {...fields(), result: 'failure', code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code)
            ? code : 'METADATA_SAVE_FAILED'});
        dialog.querySelector('[role="alert"]')!.textContent = t('workbench.saveFailed');
        dialog.inert = false;
    }
}
