import type { IAgentConfigService } from '@nestos/kernel-adapters/contracts';
import type { ContextMenuConfig, MenuItem } from '@nestos/ui-common-adapter';
import type { IFileSystem } from '@nestos/vfs-core';

export interface NodeItem {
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
                onClick: async () => (await import('./ai-dialogs')).showAgentDialog(node, agentService, engine, agent),
            }, {
                id: 'ai:setInitialPrompt', label: metadata?.ai_initialPrompt ? '💬 新建提示（已设置）' : '💬 设置新建提示...',
                onClick: async () => (await import('./ai-dialogs')).showPromptDialog(node, engine, 'ai_initialPrompt'),
            });
        } else {
            items.push({
                id: 'ai:setSystemPrompt', label: metadata?.ai_systemPrompt ? '🔧 系统提示（已自定义）' : '🔧 自定义系统提示...',
                onClick: async () => (await import('./ai-dialogs')).showPromptDialog(node, engine, 'ai_systemPrompt'),
            });
        }
        return items;
    }};
}
