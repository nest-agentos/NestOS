import { CONTEXT_TOOL_IDS, estimateRequestTokens, type ToolDefinition } from '@nestos/llm-context';
import { effectiveTools, loadedTools } from './calls';
import type { Args, State } from './types';

export interface Discovery {
    name?: string;
    recent: Array<{name: string; exchange: number}>;
    visible: string[];
    exact?: string[];
    deferredCount?: number;
}

const MAX_SCHEMA_BYTES = 8192;
const isMcp = (tool: ToolDefinition) => /^mcp(?:_resource|_prompt)?__/.test(nameOf(tool));
const KEEP_EXCHANGES = 3;
const nameOf = (tool: ToolDefinition) => tool.function?.name ?? tool.name ?? '';
const cost = (tools: ToolDefinition[]) => estimateRequestTokens({ tools });
const budget = (state: State) => Math.min(MAX_SCHEMA_BYTES,
    Math.floor((state.input.contextCompaction?.maxInputTokens ?? 64_000) / 20));

function topics(tools: ToolDefinition[]) {
    const names = new Set<string>();
    for (const tool of tools) {
        const id = nameOf(tool).replace(/^mcp[_./-]+/i, '').split(/[_./-]/)[0];
        if (/^[a-zA-Z0-9]{2,24}$/.test(id)) names.add(id);
        if (names.size === 10) break;
    }
    return names.size ? ' Name prefixes: ' + [...names].join(', ') + '.' : '';
}

function searchDefinition(name: string, tools: ToolDefinition[]): ToolDefinition {
    return { type: 'function', function: {
        name, description: `Find and load authorized tools (${tools.length} available).${topics(tools)} Call alone before using missing tools. Search short keywords, select:Name1,Name2 or * to browse. Use offset to page.`,
        parameters: { type: 'object', required: ['query'], additionalProperties: false, properties: {
            query: {type: 'string', minLength: 1, maxLength: 256},
            offset: {type: 'integer', minimum: 0}, max_results: {type: 'integer', minimum: 1, maximum: 8},
        } },
    } };
}

function catalog(state: State, tools: ToolDefinition[]) {
    const allowed = new Set(state.input.allowedToolIds);
    for (const tool of loadedTools(state)) allowed.add(nameOf(tool.definition));
    return tools.filter(tool => !tool.function || allowed.has(nameOf(tool)));
}

function searchName(state: State, tools: ToolDefinition[]) {
    const taken = new Set([...(state.input.allowedToolIds ?? []), ...tools.map(nameOf)]);
    let name = 'ToolSearch', suffix = 0;
    while (taken.has(name)) name = 'ToolSearch_' + ++suffix;
    return name;
}

function pinned(state: State, tool: ToolDefinition) {
    if (!tool.function || nameOf(tool) === state.input.subtaskTool) return true;
    return !!state.context && CONTEXT_TOOL_IDS.some(id => id === nameOf(tool));
}

export function remember(state: State, names: string[]) {
    if (!state.discovery?.name) return;
    const selected = new Set(names);
    const previous = state.discovery.recent.filter(item => !selected.has(item.name));
    const recent = [...selected].map(name => ({name, exchange: state.exchanges}));
    state.discovery = {...state.discovery, recent: [...recent, ...previous].slice(0, 32)};
}

function prioritized(state: State, tools: ToolDefinition[]) {
    const byName = new Map(tools.map(tool => [nameOf(tool), tool]));
    const recent = state.discovery!.recent.filter(item => state.exchanges - item.exchange < KEEP_EXCHANGES && byName.has(item.name));
    const requested = recent.map(item => byName.get(item.name)!);
    for (const item of recent) byName.delete(item.name);
    const deferred = new Set([...(state.input.externalToolIds ?? []), ...(state.input.deferredToolIds ?? [])]);
    const common = [...byName.values()].filter(tool => !isMcp(tool) && !deferred.has(nameOf(tool))).slice(0, 6);
    return {recent, requested, common};
}

function fit(state: State, tools: ToolDefinition[], name: string) {
    const core = tools.filter(tool => pinned(state, tool));
    const optional = tools.filter(tool => !pinned(state, tool));
    const {recent, requested, common} = prioritized(state, optional);
    const output = [...core, searchDefinition(name, optional)];
    const exact = state.discovery!.exact?.filter(id => recent.some(item => item.name === id));
    const limit = budget(state);
    let used = cost(output);
    for (const tool of [...requested, ...common]) {
        const next = used + 1 + estimateRequestTokens(tool);
        // Keep the most recent explicit group together until eviction.
        const explicit = exact?.includes(nameOf(tool));
        const first = tool === requested[0] && recent[0].exchange === state.exchanges;
        if (next > (first || explicit ? MAX_SCHEMA_BYTES : limit)) continue;
        output.push(tool);
        used = next;
    }
    state.discovery = {name, recent, ...(exact?.length && {exact}), visible: output.map(nameOf), deferredCount: tools.length + 1 - output.length};
    return output;
}

function fits(tools: ToolDefinition[], limit: number) {
    let used = cost([]) - 1;
    for (const tool of tools) {
        used += 1 + estimateRequestTokens(tool);
        if (used > limit) return false;
    }
    return true;
}

export function projectTools(state: State, definitions: ToolDefinition[]) {
    if (!state.discovery || !state.input.allowedToolIds || !state.capabilities?.toolHandleId) return definitions;
    const tools = catalog(state, definitions);
    if ((tools.filter(isMcp).length <= 10 && fits(tools, budget(state))) || tools.every(tool => pinned(state, tool))) {
        state.discovery = {recent: [], visible: []};
        return tools;
    }
    return fit(state, tools, searchName(state, tools));
}

function score(tool: ToolDefinition, words: string[]) {
    const name = nameOf(tool).toLowerCase();
    const description = typeof tool.function?.description === 'string' ? tool.function.description.toLowerCase() : '';
    let points = 0;
    for (const word of words) {
        if (name === word) points += 100;
        else if (name.includes(word)) points += 10;
        else if (description.includes(word)) points++;
    }
    return points;
}

function matches(tools: ToolDefinition[], query: string) {
    const text = query.trim().toLowerCase();
    if (text === '*') return tools;
    if (text.startsWith('select:')) {
        const index = new Map(tools.map(tool => [nameOf(tool), tool]));
        return [...new Set(query.trim().slice(7).split(',').map(s => s.trim()))]
            .flatMap(id => index.has(id) ? [index.get(id)!] : []);
    }
    const words = text.split(/[\s,]+/).filter(Boolean).slice(0, 16);
    return tools.map(tool => ({tool, score: score(tool, words)})).filter(row => row.score > 0)
        .sort((a,b) => b.score - a.score).map(row => row.tool);
}

export function discover(state: State, args: Args) {
    const available = catalog(state, effectiveTools(state)).filter(tool => !pinned(state, tool));
    const found = matches(available, String(args.query));
    const offset = Number(args.offset ?? 0);
    const page = found.slice(offset, offset + Number(args.max_results ?? 5)).map(nameOf);
    remember(state, page);
    state.discovery = {...state.discovery!, exact: /^select:/i.test(String(args.query).trim()) ? page : []};
    return {matches: page, total: found.length, nextOffset: offset + page.length < found.length ? offset + page.length : null};
}

export function searchSchema(state: State) {
    const name = state.discovery?.name;
    return name ? searchDefinition(name, []).function!.parameters : undefined;
}

export function projectionStats(state: State, tools: ToolDefinition[]) {
    return {exchange: state.exchanges, toolCount: tools.length, toolSchemaBytes: cost(tools),
        schemaBudgetBytes: budget(state), deferredCount: state.discovery?.deferredCount ?? 0};
}
