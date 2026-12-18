import {deliveryProjection} from './delivery-current';
export const kanbanJournalOptions = {projection:deliveryProjection,directory: '/var/lib/kanban', artifactScheme: 'nestos-kanban-artifact:'};
export const boardIndexPath = kanbanJournalOptions.directory + '/automation-board-index.seq';
