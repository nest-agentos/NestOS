import type {RoomMember, RoomSettings} from './rooms';

export const DISCUSSION_BUILTINS = ['news-event', 'cyber-incident', 'life-decision', 'public-issue',
    'article-breakdown', 'event-commentary', 'style-imitation', 'literary-creation', 'review', 'code-security',
    'incident-postmortem', 'product-review', 'deep-research', 'brainstorm', 'debate', 'panel', 'information-analysis'] as const;

export type DiscussionRole = Omit<RoomMember, 'target' | 'modelId' | 'reasoningEffort'>;
export interface DiscussionGroup {
    name: string;
    settings: Omit<RoomSettings, 'title' | 'members'>;
    roles: DiscussionRole[];
}
export interface DiscussionGroupEntry {id: string; revision: number; group: DiscussionGroup | null}
export interface DiscussionGroupSummary {id: string; name: string | null}
export interface DiscussionGroupVersion {revision: number; savedAt: number; isDefault: boolean}
export type DiscussionGroupsRead = {operationId: string} & (
    | {kind: 'catalog'}
    | {kind: 'index'}
    | {kind: 'history'; id: string; version?: number}
);
export type DiscussionGroupsView =
    | {kind: 'catalog'; entries: DiscussionGroupEntry[]}
    | {kind: 'index'; groups: DiscussionGroupSummary[]}
    | {kind: 'history'; entry: DiscussionGroupEntry; versions: DiscussionGroupVersion[]; previous?: DiscussionGroup | null};
export type DiscussionGroupChange = {id: string; revision: number; operationId: string} & (
    | {kind: 'save'; group: DiscussionGroup}
    | {kind: 'restore'; version: number}
    | {kind: 'reset'}
);
