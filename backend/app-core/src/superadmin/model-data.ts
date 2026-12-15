import {MAIL_BODY_TOOL} from '@nestos/superadmin';

/** Older project file tool results were saved in the conversation as JSON. */
export function containsLegacyProjectContent(messages: readonly {role: string; content?: unknown}[]): boolean {
    return messages.some(message => message.role === 'tool' && hasFileBody(message.content));
}

function hasFileBody(content: unknown): boolean {
    if (Array.isArray(content)) return content.some(part => hasFileBody(part?.text));
    if (typeof content !== 'string' || !content.includes('"projectId"') || !content.includes('"bytesRead"')) return false;
    try {
        const value = JSON.parse(content);
        return typeof value?.projectId === 'string' && typeof value.path === 'string'
            && typeof value.bytesRead === 'number' && typeof value.content === 'string';
    } catch {return false;}
}
export function mailBodyTaskIds(messages: readonly {role: string; content?: unknown}[]): string[] {
    const ids = new Set<string>();
    const visit = (content: unknown) => {
        if (Array.isArray(content)) {for (const part of content) visit(part?.text ?? part?.content); return;}
        const read = readBodyResult(content);
        if (read) ids.add(read.taskId);
    };
    for (const message of messages) if (message.role === 'tool') visit(message.content);
    return [...ids];
}

function readBodyResult(content: unknown): {taskId: string} | undefined {
    if (typeof content !== 'string' || (!content.includes(MAIL_BODY_TOOL) && !content.includes('collection_'))) return;
    try {
        const read = JSON.parse(content);
        if (['collection_read','collection_analyze'].includes(read?.tool) && typeof read.taskId === 'string') return read;
        if (read?.tool === MAIL_BODY_TOOL && typeof read.body === 'string' && typeof read.taskId === 'string') return read;
    } catch { /* Other tool output is often unstructured. */ }
}
