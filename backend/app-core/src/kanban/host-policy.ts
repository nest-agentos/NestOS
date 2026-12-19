import {deliveryProjection} from './delivery-current';
const listPrefixes=['record-conversation:','conversation-index/','management-current/','management-operation-scopes:',
    'management-operation-scope:','management-integrated:','review-operations:','review-settled/','review-cleanup:',
    'automatic-delivery:','verification-current/','verification-record:','verification-list/','record-attention-dismissal:'];
export const kanbanJournalOptions = {listPrefixes,livePrefixes:['development-lifecycle:','record-control:'],projection:deliveryProjection,directory: '/var/lib/kanban', artifactScheme: 'nestos-kanban-artifact:'};
export const boardIndexPath = kanbanJournalOptions.directory + '/automation-board-index.seq';
