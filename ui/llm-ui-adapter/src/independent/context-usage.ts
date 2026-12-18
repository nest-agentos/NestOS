import {t} from '@nestos/common';
import type {ExtensionRenderer, MessagePart} from '@nestos/llm-ui';
import type {ExecutionNode} from '@nestos/llm-session/contracts';

export const contextUsagePart = 'nestos.context-usage';
const bytes = ['systemPrompt','project','skills','skillIndex','toolDefinitions','mcpDefinitions',
    'currentInput','history','toolResults','other'] as const;
const counts = ['removedMessages','externalizedToolOutputs','remainingTokens'] as const;
const size = (n: number) => n < 1024 ? n + ' B' : (n / 1024).toFixed(1) + ' KiB';

/** Project counters only, including for historical Flow requests. */
export function contextUsageParts(node: ExecutionNode): MessagePart[] {
    const meta = node.data.metaInfo;
    const last = Array.isArray(meta?.requests) ? meta.requests.at(-1) : undefined;
    const value = meta?.contextUsage ?? last?.request?.contextUsage;
    if (!Number.isSafeInteger(value?.total) || value.total < 0) return [];
    const data: Record<string, number | boolean> = {total: value.total, estimated: value.estimated === true};
    for (const key of [...bytes, ...counts]) {
        if (Number.isSafeInteger(value[key]) && value[key] >= 0) data[key] = value[key];
    }
    return [{kind:'extension', id:node.id+'-usage', type:contextUsagePart, data}];
}

export const contextUsageRenderer: ExtensionRenderer = (root, part) => {
    const details = document.createElement('details'), title = document.createElement('summary');
    const table = document.createElement('table');
    details.append(title, table);
    root.append(details);
    function update(next: typeof part) {
        const data = next.data as Record<string, number>;
        title.textContent = t('contextStats.total', {size:size(data.total)});
        table.replaceChildren();
        for (const key of [...bytes, ...counts]) {
            if (!data[key] && !(key === 'remainingTokens' && data[key] === 0)) continue;
            const row = table.insertRow();
            const label = key === 'remainingTokens' && data.estimated ? 'estimated' : key;
            row.insertCell().textContent = t(`contextStats.${label}` as const);
            row.insertCell().textContent = counts.some(name => name === key) ? String(data[key]) : size(data[key]);
        }
    }
    update(part);
    return {update, destroy: () => details.remove()};
};
