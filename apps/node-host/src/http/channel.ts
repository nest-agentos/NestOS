import {lstat} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import type {IncomingMessage, ServerResponse} from './message-types';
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

/** Stop polling and release the user binding when the channel permission is withdrawn. */
export function managedUserChannel(open: () => UserChannel, gate: import('../storage/user-module-permissions').UserModuleGate,
    auditFailure: (error: unknown) => void): UserChannel {
    let channel: UserChannel | undefined, tail: Promise<unknown> = Promise.resolve(), closed = false, requested = false;
    const sync = () => {
        const next = tail.catch(() => {}).then(async () => {
            if (closed || !gate.allows('channel.use')) {
                const previous = channel; channel = undefined;
                await previous?.close(); return;
            }
            if (!requested || channel) return;
            const opened = open();
            try {await opened.start(); channel = opened;}
            catch (error) {await opened.close(); throw error;}
        });
        tail = next;
        return next;
    };
    const unsub = gate.subscribe(() => {if (requested) void sync().catch(auditFailure);});
    const start = () => {requested = true; return sync();};
    return {
        start,
        handle: async (request, response) => {
            gate.require('channel.use');
            await start();
            gate.require('channel.use');
            if (!channel) throw new Error('User channel is closed');
            return channel.handle(request, response);
        },
        close: async () => {unsub(); closed = true; await sync();},
    };
}
