import {FSError} from '@nestos/vfs-core';
import {parseUniqueJSON} from '../runtime/strict-json';
import type {McpReleases} from './mcp-releases';
import type {McpProxies} from './mcp-proxy';
import {json, readBytes} from './http-response';
import type {IncomingMessage, ServerResponse} from './message-types';
import type {CheckSession, McpGrants, McpIdentity} from '../storage/mcp-grants';

export async function serveMcpGrants(grants: McpGrants, request: IncomingMessage, response: ServerResponse,
    identity: McpIdentity, checkSession: CheckSession, proxies?: McpProxies, releases?:McpReleases) {
    const headers = request.headers;
    const host = headers[':authority'] ?? headers.host;
    if (request.method !== 'POST' || !/^application\/json(?:\s*;.*)?$/i.test(headers['content-type'] ?? ''))
        throw new FSError('EINVAL', 'MCP grant management requires a JSON POST');
    if (!host || headers.origin !== 'https://' + host || headers.authorization !== undefined)
        throw new FSError('EACCES', 'MCP grant management requires the local workbench');
    if (headers['sec-fetch-site'] && headers['sec-fetch-site'] !== 'same-origin')
        throw new FSError('EACCES', 'Cross-site MCP grant management is denied');
    let input: unknown;
    try {input = parseUniqueJSON(new TextDecoder('utf-8',{fatal:true}).decode(await readBytes(request,undefined,4096)));}
    catch {throw new FSError('EINVAL','Invalid grant command');}
    if(releases&&(input as {action?:unknown})?.action==='release')
        return json(response,200,await releases.approve(identity,input));
    const result = proxies && (input as {action?:unknown})?.action === 'bindProxy'
        ? await proxies.bind(identity,input) : await grants.manage(identity,input,checkSession);
    if('grants' in result && result.grants) {
        releases?.list(identity,result.grants);
        for(const grant of result.grants)if(proxies?.connected(grant.id))grant.proxyActive=true;
    }
    json(response, 200, result);
}
