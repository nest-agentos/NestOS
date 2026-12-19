import {deliveryProjection} from './delivery-current';
export const kanbanJournalOptions = {livePrefixes:['development-lifecycle:'],projection:deliveryProjection,directory: '/var/lib/kanban', artifactScheme: 'nestos-kanban-artifact:'};
export const boardIndexPath = kanbanJournalOptions.directory + '/automation-board-index.seq';
