import {ACTION_ICONS, CHAT_ICONS, PROJECT_ACTION_ICONS, KANBAN_TYPE_ICONS, t, createModuleLogger} from '@nestos/common';
import type {KanbanPresentation, KanbanUIOptions} from '@nestos/kanban-ui';
import {workspaceHash} from '@nestos/app-contracts/routing';
const log = createModuleLogger('kanban');
export const kanbanPresentation: KanbanPresentation = {
    typeIcons: KANBAN_TYPE_ICONS,
    defaultDecisionModuleId: 'software-development',
    resourceRole: (reference,references) => reference.system==='nestos-remote-project'&&references.some(ref=>ref.system==='nestos-primary-project')?t(references.some(ref=>ref.system==='nestos-primary-project'&&ref.id===reference.id)?'kanban.primaryProject':'kanban.secondaryProject'):undefined,
    resourceLabel: (reference,resources) => {
        if(reference.system!=='nestos-remote-project')return;
        return resources?.find(row=>row.reference.system===reference.system&&row.reference.id===reference.id)?.label
            ??t(resources===undefined?'kanban.projectNamesUnavailable':'kanban.projectReferenceUnavailable');
    },
    resourceOrder: (reference,references) => references.some(ref=>ref.system==='nestos-primary-project'&&ref.id===reference.id)?0:1,
    text: (key, values) => t(`kanban.${key}` as Parameters<typeof t>[0], values),
    icons: {search: CHAT_ICONS.search, filter: ACTION_ICONS.filter, session: ACTION_ICONS.chat, skip: ACTION_ICONS.markRead, clock: ACTION_ICONS.clock, refreshView: ACTION_ICONS.refreshView, more: CHAT_ICONS.more, close: ACTION_ICONS.close, back: ACTION_ICONS.back, copy: CHAT_ICONS.copy, link: ACTION_ICONS.link, archive: PROJECT_ACTION_ICONS.archive, delete: CHAT_ICONS.delete, run: ACTION_ICONS.run, pause: ACTION_ICONS.pause, resume: ACTION_ICONS.run, fix: ACTION_ICONS.fix, edit: ACTION_ICONS.edit},
    statusIcons: {running: ACTION_ICONS.refreshView, completed: ACTION_ICONS.markRead, cancelled: ACTION_ICONS.close,
        error: PROJECT_ACTION_ICONS.warning, unknown: PROJECT_ACTION_ICONS.warning, 'waiting-input': PROJECT_ACTION_ICONS.warning,
        'waiting-dependency': ACTION_ICONS.clock, 'waiting-verification': ACTION_ICONS.clock, paused: ACTION_ICONS.pause, queued: ACTION_ICONS.clock,
        'waiting-start': ACTION_ICONS.clock, preparing: ACTION_ICONS.refreshView, analyzing: ACTION_ICONS.refreshView,
        review: ACTION_ICONS.markRead, pausing: ACTION_ICONS.pause, resuming: ACTION_ICONS.run, cancelling: ACTION_ICONS.close},
    referenceUrl: path => location.href.split('#')[0] + workspaceHash('kanban', path),
    log: event => {if (event.result === 'failure') log.warn('kanban.ui', event); else log.debug('kanban.ui', event);},
};
/** Product deployment guidance is supplied to the portable view through a semantic port. */
export const kanbanReviewGuidance: NonNullable<KanbanUIOptions['reviewGuidance']> = (board, item) => {
    if (!item.externalRefs?.some(ref => ref.system === 'nestos-worktree') && board.automation?.preparation?.id !== 'git-worktree') return;
    return {title: t('kanban.developmentReview.title'), paragraphs: [
        t('kanban.developmentReview.pending'), t('kanban.developmentReview.switch'), t('kanban.developmentReview.verify'),
        t('kanban.developmentReview.accept'), t('kanban.developmentReview.mergeAnalysis'), t('kanban.developmentReview.mergeConfirm'),
        t('kanban.developmentReview.reject'), t('kanban.developmentReview.cleanup'),
    ]};
};
