import {getLocale, ROOM_AVATARS, t, type LocaleKey} from '@nestos/common';
import type {RoomPresentation} from '@nestos/llm-ui/rooms';

const profileKey = 'nestos.room.memberProfiles.v2';
let memoryProfiles: unknown;

export function roomPresentation(): RoomPresentation {
    return {
        locale: getLocale(),
        translate: (key, params) => t(key as LocaleKey, params),
        avatars: ROOM_AVATARS,
        profiles: {
            read() {
                try {
                    const value = localStorage.getItem(profileKey);
                    return value === null ? undefined : JSON.parse(value);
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
