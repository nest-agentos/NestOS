import {ResourceCommand, type ResourceScope, type ChatMention} from '@nestos/app-contracts';
import {t} from '@nestos/common';
import type {ICommandBus} from '@nestos/llm-session/contracts';

export function presentChatMention(item: ChatMention) {
    return {...item, label: `${t(`room.mention.${item.kind}`)} · ${item.label}${item.brief ? ' · ' + t('room.referenceBrief') : ''}`};
}

export function sessionReferenceCandidates(commands: ICommandBus | undefined, scope: ResourceScope | (() => Promise<ResourceScope>), hint = false) {
    return async (query: string, options: {signal: AbortSignal}) => {
        if (!commands) return [];
        if (hint && !query) return [{id: 'session', label: t('room.mention.session'), insertText: '@session:'}];
        if (!query.startsWith('session:')) return [];
        const keyword = query.slice('session:'.length);
        if (!keyword) return [];
        const selected = typeof scope === 'function' ? await scope() : scope;
        const items = await commands.execute<ChatMention[]>(ResourceCommand.SessionSearch, {scope: selected, query: keyword});
        return options.signal.aborted ? [] : items.map(presentChatMention);
    };
}

export async function sessionReferenceExcerpt(commands: ICommandBus | undefined, scope: ResourceScope, text: string): Promise<string> {
    if (!commands || !/@\{(?:native-)?session:/u.test(text)) return '';
    return commands.execute<string>(ResourceCommand.SessionExcerpt, {scope, text});
}
