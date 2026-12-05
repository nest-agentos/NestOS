import {lstat, readFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import type {IncomingMessage, ServerResponse} from './message-types';
import type {ApplicationClient} from '@nestos/app-contracts/services';
import {channelEnabled, personalChannelPlatforms, type HttpChannelSettings} from '../runtime/profile';
import type {HttpHostOptions} from './start-host';

export interface UserChannel {
    start(): Promise<void>;
    close(): Promise<void>;
    handle(request: IncomingMessage, response: ServerResponse): Promise<void>;
}

export interface ChannelHost {
    personalBots?: number;
    start?(): Promise<void> | undefined;
    close?(): Promise<void> | undefined;
    open(options: {ownerId: string; directory: string; siteOrigin?: string;
        openApplication(): Promise<ApplicationClient & {close(): Promise<void>}>;
        authorized(): Promise<boolean>}): UserChannel;
}

export const channelRoute = (pathname: string) => pathname === '/api/channel' || pathname === '/api/channel/status';
export const channelDirectory = (internal: string) => path.join(internal, 'private', 'channel');

type BotHostSettings = {wechat: boolean; platforms: Array<typeof personalChannelPlatforms[number]>;
    ownershipPath: string; teams?: HttpChannelSettings['teams']};

export async function loadChannelHost(options: HttpHostOptions): Promise<ChannelHost | undefined> {
    const settings = options.channel;
    if (!settings || !channelEnabled(settings)) return;
    const platforms = personalChannelPlatforms.filter(platform => settings[platform]);
    const directory = await channelBundleDirectory(options, platforms.length > 0);
    try {
        const file = pathToFileURL(path.join(directory, 'host.mjs')).href;
        const module: {createChannelHost?: (verifyPin: boolean, settings: BotHostSettings) => ChannelHost} = await import(file);
        const host = module.createChannelHost?.(settings.verifyPin, {wechat: settings.wechat, platforms, teams: settings.teams,
            ownershipPath: path.join(options.root, '_meta', 'channel-bots.sqlite')});
        if (!host || typeof host.open !== 'function' || (platforms.length && host.personalBots !== 1)) throw new Error('CHANNEL_MODULE_INVALID');
        return host;
    } catch (cause) {
        throw Object.assign(new Error('Install a compatible Channel host.mjs for this HTTP host'), {cause, code: 'CHANNEL_MODULE_UNAVAILABLE'});
    }
}

async function channelBundleDirectory(options: HttpHostOptions, personal: boolean) {
    const bundled = options.channelReleaseDir;
    if (bundled) {
        try {
            const meta: {hostRevision?: string; channelRevision?: string} = JSON.parse(await readFile(path.join(bundled, 'build.json'), 'utf8'));
            if (![meta.hostRevision, meta.channelRevision].every(revision => /^[a-f0-9]{40}$/.test(revision ?? '')))
                throw new Error('CHANNEL_BUILD_METADATA_INVALID');
            console.info(`[Channel] hostRevision=${meta.hostRevision} channelRevision=${meta.channelRevision}`);
            return bundled;
        } catch (error) {
            if (personal || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
    }
    return path.join(options.root, 'bin', 'channel', 'current');
}

export async function hasChannelState(usersDir: string, userId: string, settings?: HttpChannelSettings): Promise<boolean> {
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(userId)) return false;
    const directory = channelDirectory(path.join(usersDir, userId, '.nestos'));
    const states = settings?.wechat === false ? [] : ['state'];
    states.push(...personalChannelPlatforms.filter(platform => settings?.[platform]).map(platform => 'state-' + platform));
    const results = await Promise.all(states.map(async state => {
        try {return (await lstat(path.join(directory, state, 'channel.sqlite'))).isFile();}
        catch (error) {if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error;}
    }));
    return results.some(Boolean);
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
