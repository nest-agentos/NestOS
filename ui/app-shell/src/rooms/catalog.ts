import {t} from '@nestos/common';
import type {RoomTemplate} from '@nestos/llm-ui/rooms';
import type {DiscussionGroup, DiscussionGroupEntry} from '@nestos/app-contracts/services';

export {defaultDiscussionGroups, roomRoles, roomRoleGroups, roomTemplates, upgradeRoomRoles} from '@nestos/app-contracts';

export function mergeDiscussionTemplates(defaults: readonly RoomTemplate[], entries: DiscussionGroupEntry[]): RoomTemplate[] {
    const overrides = new Map(entries.map(({id, group}) => [id, group]));
    const templates = defaults.map(template => {
        const group = overrides.get(template.id);
        overrides.delete(template.id);
        return group ? {...template, ...templateFromGroup(template.id, group, template.group), description: undefined} : template;
    });
    const custom = [...overrides].flatMap(([id, group]) => group ? [templateFromGroup(id, group, t('room.presetGroup.custom'))] : []);
    return [...templates.filter(template => template.id !== 'blank'), ...custom, ...templates.filter(template => template.id === 'blank')];
}

function templateFromGroup(id: string, group: DiscussionGroup, category?: string): RoomTemplate {
    return {id, name: group.name, settings: group.settings, roles: group.roles, group: category};
}
