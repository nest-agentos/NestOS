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
