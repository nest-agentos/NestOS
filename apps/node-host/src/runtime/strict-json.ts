/** Reject duplicate object keys, including identical keys written with different JSON escapes. */
export function parseUniqueJSON(text: string): unknown {
    const value: unknown = JSON.parse(text);
    const stack: Set<string>[] = [];
    const separator = /\s*:/y;
    for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]]/g)) {
        const token = match[0];
        if (token === '{' || token === '[') {
            if (stack.length >= 64) throw new SyntaxError('JSON nesting limit exceeded');
            stack.push(new Set());
        } else if (token === '}' || token === ']') {
            stack.pop();
        } else {
            separator.lastIndex = match.index + token.length;
            if (!separator.test(text)) continue;
            const keys = stack.at(-1)!, key = JSON.parse(token) as string;
            if (keys.has(key)) throw new SyntaxError('Duplicate JSON key');
            keys.add(key);
        }
    }
    return value;
}
