import type {RoomSettings, RoomSettingsVersion} from '@nestos/app-contracts/services';
import {fail, textSize} from './rules';

export interface SettingsVersion extends RoomSettingsVersion {settings: RoomSettings}

const automaticLimit = 20;
const namedLimit = 10;

export function previousSettings(room: {revision: number; settings: RoomSettings}): SettingsVersion {
    return {id: `revision-${room.revision}`, createdAt: Date.now(), settings: room.settings};
}

export function namedSettings(id: string, name: string, settings: RoomSettings): SettingsVersion {
    if (typeof name !== 'string' || !name.trim() || textSize(name.trim()) > 120) return fail('ROOM_BACKUP_NAME_INVALID');
    return {id, name: name.trim(), createdAt: Date.now(), settings};
}

export function recordSettingsVersion(versions: RoomSettingsVersion[], {id, name, createdAt}: SettingsVersion) {
    const version = {id, name, createdAt};
    if (name !== undefined) {
        if (versions.filter(item => item.name !== undefined).length >= namedLimit) return fail('ROOM_BACKUP_LIMIT');
        return {next: [version, ...versions], expired: []};
    }
    const expired = versions.filter(item => item.name === undefined).slice(automaticLimit - 1).map(item => item.id);
    return {next: [version, ...versions.filter(item => !expired.includes(item.id))], expired};
}
