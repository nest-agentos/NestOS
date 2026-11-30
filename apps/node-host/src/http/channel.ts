import {lstat} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import type {IncomingMessage, ServerResponse} from 'node:http';
import type {ApplicationClient} from '@nestos/app-contracts/services';
import type {HttpHostOptions} from './start-host';

export interface UserChannel {
    start(): Promise<void>;
    close(): Promise<void>;
    handle(request: IncomingMessage, response: ServerResponse): Promise<void>;
}

export interface ChannelHost {
    open(options: {ownerId: string; directory: string; siteOrigin?: string;
        openApplication(): Promise<ApplicationClient & {close(): Promise<void>}>;
        authorized(): Promise<boolean>}): UserChannel;
}

export const channelRoute = (pathname: string) => pathname === '/api/channel' || pathname === '/api/channel/status';
export const channelDirectory = (internal: string) => path.join(internal, 'private', 'channel');

export async function loadChannelHost(options: HttpHostOptions): Promise<ChannelHost | undefined> {
    if (!options.channel?.wechat) return;
    const file = path.join(options.root, 'bin', 'channel', 'current', 'host.mjs');
    const url = pathToFileURL(file).href;
    try {
        const module: {createChannelHost?: (verifyPin: boolean) => ChannelHost} = await import(url);
        const host = module.createChannelHost?.(options.channel.verifyPin);
        if (!host || typeof host.open !== 'function') throw new Error('CHANNEL_MODULE_INVALID');
        return host;
    } catch (error) {
        throw Object.assign(new Error('WeChat Channel is enabled; install a compatible host.mjs in bin/channel/current'), {
            cause: error, code: 'CHANNEL_MODULE_UNAVAILABLE'
        });
    }
}

export async function hasChannelState(usersDir: string, userId: string): Promise<boolean> {
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(userId)) return false;
    const directory = channelDirectory(path.join(usersDir, userId, '.nestos'));
    try {return (await lstat(path.join(directory, 'state', 'channel.sqlite'))).isFile();}
    catch (error) {if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error;}
}
