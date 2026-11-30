export type ChatReference = {kind: 'file' | 'session' | 'native-session' | 'artifact'; id: string; mode?: 'brief'};


export interface ChatMention {
    kind: ChatReference['kind'] | 'connection' | 'harness';
    id: string;
    label: string;
    insertText: string;
    brief?: boolean;
}
export interface ChatReferenceItem {
    reference: ChatReference;
    title: string;
    markdown: string;
    truncated: boolean;
    branch?: string;
    head?: string;
}

export function chatReferenceToken(reference: ChatReference): string {
    return '@{' + reference.kind + ':' + encodeURIComponent(reference.id) + (reference.mode ? ':brief' : '') + '}';
}

/** Rich references carry typed identity separately from plain @recipient names. */
export function chatReferences(text: string): ChatReference[] {
    const references = new Map<string, ChatReference>();
    for (const match of text.matchAll(/@\{/g)) {
        const token = /^@\{(file|session|native-session|artifact):([^{}:\s]{1,4096})(:brief)?\}/u.exec(text.slice(match.index));
        if (!token) throw new Error('CHAT_REFERENCE_INVALID');
        const kind = token[1] as ChatReference['kind'];
        const id = decodeURIComponent(token[2]);
        if (!id || id.includes('\0') || token[3] && kind !== 'session' && kind !== 'native-session') throw new Error('CHAT_REFERENCE_INVALID');
        const reference: ChatReference = {kind, id, ...(token[3] && {mode: 'brief'})};
        references.set(chatReferenceToken(reference), reference);
        if (references.size > 4) throw new Error('CHAT_REFERENCE_LIMIT');
    }
    return [...references.values()];
}
