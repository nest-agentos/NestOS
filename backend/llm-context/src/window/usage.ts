export interface ContextUsage {
    /** Disjoint UTF-8 JSON byte counts. MCP definitions are a subset of toolDefinitions. */
    systemPrompt: number;
    project: number;
    skills: number;
    skillIndex: number;
    toolDefinitions: number;
    mcpDefinitions: number;
    history: number;
    currentInput: number;
    toolResults: number;
    other: number;
    total: number;
    removedMessages?: number;
    externalizedToolOutputs?: number;
    remainingTokens?: number;
    estimated?: boolean;
}

const encoder = new TextEncoder();
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value ?? null)).length;
type Message = {role?: string; tags?: string[]; content?: unknown};

function category({role, tags, content}: Message, current: boolean) {
    if (role === 'tool') return 'toolResults';
    if (role === 'user' && current) return 'currentInput';
    if (role !== 'system' && role !== 'developer') return 'history';
    if (tags?.includes('context-project')) return 'project';
    if (tags?.includes('context-skill-index')) return 'skillIndex';
    if (tags?.some(tag => tag === 'context-skill-policy' || tag === 'context-skill')) return 'skills';
    // Legacy snapshots lack source tags.
    if (!tags && typeof content === 'string' && /^\s*(?:<skill[\s>]|#\s*skill[:\s]|Skill .+ — critical rules:)/i.test(content)) return 'skills';
    return 'systemPrompt';
}

function mcpBytes(tools: unknown[]) {
    let result = 0;
    for (const raw of tools) {
        const tool = raw as {function?: {name?: string}; name?: string};
        if (/^mcp(?:_resource|_prompt)?__/.test(tool?.function?.name ?? tool?.name ?? '')) result += bytes(raw);
    }
    return result;
}

/** Measure the assembled request without retaining any content or tool names. */
export function measureContextUsage<T extends {messages?: unknown[]; tools?: unknown[]}>(request: T): ContextUsage {
    const {messages = [], tools, ...parameters} = request;
    const usage: ContextUsage = {systemPrompt: 0, project: 0, skills: 0, skillIndex: 0, toolDefinitions: 0,
        mcpDefinitions: 0, history: 0, currentInput: 0, toolResults: 0, other: 0, total: 0};
    const rows = messages as Message[];
    let current = -1;
    rows.forEach((row, index) => {
        if (row?.role === 'user' && !row.tags?.includes('context-reference') && !row.tags?.includes('context-notes')) current = index;
    });
    for (const [index, message] of rows.entries()) {
        const count = bytes(message);
        usage[category(message ?? {}, index === current)] += count;
        usage.total += count;
    }
    usage.toolDefinitions = tools ? bytes(tools) : 0;
    usage.mcpDefinitions = mcpBytes(tools ?? []);
    usage.other = bytes({...parameters, ...(request.messages && {messages: []}), tools: tools ? [] : undefined})
        + Math.max(0, messages.length - 1) - (tools ? 2 : 0);
    usage.total += usage.toolDefinitions + usage.other;
    return usage;
}
