import {getLocale, ROOM_AVATARS, t, type LocaleKey} from '@nestos/common';
import type {RoomPresentation} from '@nestos/llm-ui/rooms';
import {roomRoleGroups, roomRoles, roomTemplates, upgradeRoomRoles} from './catalog';

const profileKey = 'nestos.room.memberProfiles.v2';
let memoryProfiles: unknown;

export function roomPresentation(): RoomPresentation {
    const builtinRoles = roomRoles();
    return {
        locale: getLocale(),
        translate: (key, params) => t(key as LocaleKey, params),
        avatars: ROOM_AVATARS,
        roleGroups: roomRoleGroups(),
        builtinRoles,
        templates: roomTemplates(builtinRoles),
        profiles: {
            read() {
                try {
                    const value = localStorage.getItem(profileKey);
                    return value === null ? memoryProfiles : upgradeRoomRoles(JSON.parse(value), builtinRoles);
                } catch {return memoryProfiles;}
            },
            write(value) {
                memoryProfiles = value;
                try {localStorage.setItem(profileKey, JSON.stringify(value));}
                catch { /* The in-memory value is available when storage is blocked. */ }
            },
        },
    };
}
