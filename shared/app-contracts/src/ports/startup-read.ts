import type {EventCursor} from '@nestos/vfs-core';
import type {KanbanBoardSummary,KanbanDecisionQuery,KanbanDecisionSnapshot,KanbanTaskSnapshot,KanbanTaskSnapshotOptions} from '@nestos/kanban/contracts';
import type {SuperadminOverview, SuperadminOverviewRequest} from '../superadmin';
import type {TwinViewRequest, TwinViewSnapshot} from './digital-twin';
export interface TwinStartupSelector {
    page: Exclude<TwinViewRequest['page'], 'sources'>;
    runId?: string;
}
export type * from './module-startup';
export interface StartupReadRequest {
    modules?: import('./module-startup').StartupSelection;
    documents?: string[];
    eventBaseline?: boolean;
    task?: {boardId:string;itemId:string}&KanbanTaskSnapshotOptions;
    decision?: {boardId:string;query:KanbanDecisionQuery};
    kanbanCatalog?: true | {autoOpenLocale:string};
    twin?: TwinStartupSelector;
    calendar?: true;
    inbox?: true;
    inboxPreview?: true;
    inboxThreadId?: string;
    superadminNavigation?: true;
    superadmin?: SuperadminOverviewRequest;
}
export type StartupReadSection<T>={value:T;code?:never}|{value?:never;code:string};
/** A single-use route response, not a cross-request cache or a command receipt. */
export interface StartupReadResult {
    request:StartupReadRequest;
    modules?: import('./module-startup').StartupModules;
    documents?:StartupReadSection<Record<string,unknown>>;
    eventBaseline?:StartupReadSection<EventCursor>;
    unreadNotifications?:StartupReadSection<number>;
    task?:StartupReadSection<KanbanTaskSnapshot>;
    decision?:StartupReadSection<KanbanDecisionSnapshot>;
    landingDecision?:{boardId:string;query:KanbanDecisionQuery}&StartupReadSection<KanbanDecisionSnapshot>;
    kanbanCatalog?:StartupReadSection<KanbanBoardSummary[]>;
    twin?: StartupReadSection<TwinViewSnapshot>;
    inbox?:StartupReadSection<import('@nestos/mail/contracts').MailPage>;
    inboxThread?:StartupReadSection<import('@nestos/mail/contracts').MailThreadPage>;
    superadminNavigation?: StartupReadSection<boolean>;
    superadmin?:StartupReadSection<SuperadminOverview>;
}
