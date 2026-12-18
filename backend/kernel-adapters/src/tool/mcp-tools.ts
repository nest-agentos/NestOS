import {resourceSlice} from './mcp-resource-slice';
import type { MCPDiscovery } from '@nestos/tools/mcp-contracts';
import { mcpToolId } from '@nestos/tools/mcp-contracts';
export { mcpToolId } from '@nestos/tools/mcp-contracts';
import type { IToolService, ToolDefinition, ToolExecutionContext } from '@nestos/tools/contracts';
import type { DeviceContext, IDeviceDriver } from '@nestos/vfs-core';
import { createToolProgressReporter } from '@nestos/tools';
import { LLM_IOCTL } from '../llm-management/contracts/device';

const encode = (value: string) => encodeURIComponent(value).replace(/_/g, '%5F').replace(/%/g, '_');
const decode = (value: string) => decodeURIComponent(value.replace(/_([0-9A-F]{2})/g, '%$1'));

export const mcpResourceToolId = (server: string) => `mcp_resource__${encode(server)}`;
export const mcpPromptToolId = (server: string) => `mcp_prompt__${encode(server)}`;

const DEFAULT_CATALOG_PAGE = 20;
const MAX_CATALOG_PAGE = 50;


function parseCapability(id: string) {
    const [kind, encoded, tool] = id.split('__');
    const server = decode(encoded);
    const name = kind === 'mcp' && tool ? decode(tool) : undefined;
    const canonical = kind === 'mcp_resource' ? mcpResourceToolId(server)
        : kind === 'mcp_prompt' ? mcpPromptToolId(server) : name && mcpToolId(server, name);
    if (!server || canonical !== id) throw new Error('Invalid MCP capability ID');
    return {id, server, name};
}

/** MCP device sessions never escape into Flow definitions or model arguments. */
export class MCPToolAdapter {
    constructor(private readonly driver: IDeviceDriver) {}

    private async session<T>(server: string, use: (context: DeviceContext) => Promise<T>): Promise<T> {
        if (!this.driver.open || !this.driver.ioctl) throw new Error('MCP device is unavailable');
        const base: DeviceContext = { nodeId: 'llm', name: 'llm', metadata: { resourceType: 'mcp', resourceId: server } };
        const sessionId = await this.driver.open(base, { resourceType: 'mcp', resourceId: server });
        const context = { ...base, sessionId };
        try { return await use(context); }
        finally { await this.driver.close?.(context); }
    }

    async call(server: string, tool: string, args: Record<string, unknown>, context: ToolExecutionContext): Promise<string> {
        context.signal?.throwIfAborted();
        const progress = createToolProgressReporter(context.onProgress);
        const onProgress = (value: { progress: number; total?: number; message?: string }) => {
            progress.update({ message: `${value.message ?? tool} (${value.progress}${value.total === undefined ? '' : `/${value.total}`})` });
        };
        let result: unknown;
        try { result = await this.session(server, device => this.driver.ioctl!(device, LLM_IOCTL.MCP_CALL_TOOL,
            { tool, args, timeout: context.timeoutMs, signal: context.signal, onProgress })); }
        finally { await progress.finish(); }
        if (result && typeof result === 'object' && 'isError' in result && result.isError) {
            throw new Error(`MCP tool failed: ${JSON.stringify(result)}`);
        }
        return typeof result === 'string' ? result : JSON.stringify(result);
    }

    async resolveProfiles(profiles: string[]): Promise<string[]> {
        const catalogs = await Promise.all([...new Set(profiles)].map(async server => ({ server, catalog: await this.discover(server) })));
        return catalogs.flatMap(({ server, catalog }) => [
            ...catalog.tools.map(tool => mcpToolId(server, tool.name)),
            ...(catalog.capabilities?.resources ? [mcpResourceToolId(server)] : []),
            ...(catalog.capabilities?.prompts ? [mcpPromptToolId(server)] : []),
        ]);
    }

    private discover(server: string): Promise<MCPDiscovery> {
        return this.session(server, device => this.driver.ioctl!(device, LLM_IOCTL.MCP_DISCOVER, 'tool-profile')) as Promise<MCPDiscovery>;
    }

    private prepareContent(service: IToolService, id: string, catalog: MCPDiscovery): void {
        const [kind, encoded] = id.split('__'); const server = decode(encoded);
        const resource = kind === 'mcp_resource';
        if ((resource ? mcpResourceToolId(server) : mcpPromptToolId(server)) !== id) throw new Error(`Invalid MCP capability ID: ${id}`);
        if (!(resource ? catalog.capabilities?.resources : catalog.capabilities?.prompts)) throw new Error(`MCP capability unavailable: ${id}`);
        const description = resource
            ? 'List resources or templates (templates=true) by offset/limit. Read a selected URI with uri. Continue with byteOffset and expectedDigest from the prior digest.'
            : 'List prompts by offset/limit. Supply name and args to retrieve one prompt.';
        const paging = { offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: MAX_CATALOG_PAGE } };
        const parameters = resource ? { type: 'object', properties: { uri: { type: 'string', minLength: 1 }, templates: {type: 'boolean'}, expectedDigest: {type: 'string', pattern: '^[a-f0-9]{64}$'}, byteOffset: {type: 'integer', minimum: 0}, ...paging }, additionalProperties: false }
            : { type: 'object', properties: { name: { type: 'string' }, args: { type: 'object', additionalProperties: { type: 'string' } }, ...paging }, additionalProperties: false };
        service.registerTool({ id, name: id, description, type: 'mcp', outputEncoding: 'json', sideEffect: 'external', timeoutMs: 30000, enabled: true },
            { type: 'function', function: { name: id, description, parameters } }, async (args, context) => {
                context.signal?.throwIfAborted();
                return this.content(server, resource, args, context.signal);
            });
    }

    private async content(server: string, resource: boolean, args: Record<string, unknown>, signal?: AbortSignal) {
        if (args[resource ? 'uri' : 'name'] === undefined) {
            const kind = resource ? args.templates ? 'templates' : 'resources' : 'prompts';
            const {offset = 0, limit = DEFAULT_CATALOG_PAGE} = args;
            const page = await this.session(server, device => this.driver.ioctl!(device,
                LLM_IOCTL.MCP_CATALOG_PAGE, {kind, offset, limit, signal}));
            return JSON.stringify(page);
        }
        const command = resource ? LLM_IOCTL.MCP_READ_RESOURCE : LLM_IOCTL.MCP_GET_PROMPT;
        const result = await this.session(server, device => this.driver.ioctl!(device, command,
            resource ? {uri: args.uri, signal} : {name: args.name, args: args.args, signal}));
        return resource ? resourceSlice(result, Number(args.byteOffset ?? 0), args.expectedDigest as string | undefined) : JSON.stringify(result);
    }

    async prepare(service: IToolService, ids: string[]): Promise<void> {
        const selected = ids.filter(id => /^mcp(?:_resource|_prompt)?__/.test(id)).map(parseCapability);
        const servers = new Set(selected.map(item => item.server));
        const catalogs = new Map(await Promise.all([...servers].map(async server => {
            const catalog = await this.discover(server);
            const tools = new Map(catalog.tools.map(tool => [tool.name, tool]));
            return [server, {catalog, tools}] as const;
        })));
        for (const {id, server, name} of selected) {
            const {catalog, tools} = catalogs.get(server)!;
            if (!name) {
                this.prepareContent(service, id, catalog);
                continue;
            }
            const tool = tools.get(name);
            if (!tool) throw new Error(`MCP tool not found: ${id}`);
            const named: ToolDefinition = {type: 'function', function: {name: id, description: tool.description, parameters: tool.inputSchema}};
            service.registerTool({ id, name: id, description: tool.description ?? '',
                type: 'mcp', outputEncoding: 'json', sideEffect: 'external', timeoutMs: 30000, enabled: true }, named,
            (args, context) => this.call(server, name, args, context));
        }
    }
}
