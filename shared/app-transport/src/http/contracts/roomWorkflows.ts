import {defineModule} from '@nestos/appbus/core';
import {workflowMethod} from './schema';

export const roomWorkflowsContract = {
  queries: {
    'roomWorkflows.inspectSession': {...workflowMethod('inspectSession'),safeToRetry:true},
    'roomWorkflows.previewRevision': {...workflowMethod('previewRevision'), safeToRetry: true},
    'roomWorkflows.previewAppend': {...workflowMethod('previewAppend'), safeToRetry: true},
    'roomWorkflows.readSnapshot': {...workflowMethod('readSnapshot'), safeToRetry: true},
    'roomWorkflows.readSource': {...workflowMethod('readSource'), safeToRetry: true},
    'roomWorkflows.listRuns': {...workflowMethod('listRuns'), safeToRetry: true},
    'roomWorkflows.preview': {...workflowMethod('preview'), safeToRetry: true},
    'roomWorkflows.readBranch': {...workflowMethod('readBranch'), safeToRetry: true},
    'roomWorkflows.readEntries': {...workflowMethod('readEntries'), safeToRetry: true},
    'roomWorkflows.fetchBlobLines': {...workflowMethod('fetchBlobLines'), safeToRetry: true},
    'roomWorkflows.listAudit': {...workflowMethod('listAudit'), safeToRetry: true},
    'roomWorkflows.readAudit': {...workflowMethod('readAudit'), safeToRetry: true},
  },
  commands: {
    'roomWorkflows.change': {
      operationId: (input: {operationId?: string}) => input.operationId,
      resource: (input: {projectId: string}) => ({kind: 'project', id: input.projectId}),
      ...workflowMethod('change'), idempotency: 'L2_RECORD' as const},
  },
};

export const roomWorkflowsModule = defineModule({name: 'roomWorkflows',
  queries: {
    inspectSession: 'roomWorkflows.inspectSession',
    previewRevision: 'roomWorkflows.previewRevision',
    previewAppend: 'roomWorkflows.previewAppend',
    readSnapshot: 'roomWorkflows.readSnapshot',
    readSource: 'roomWorkflows.readSource',
    listRuns: 'roomWorkflows.listRuns',
    preview: 'roomWorkflows.preview',
    readBranch: 'roomWorkflows.readBranch',
    readEntries: 'roomWorkflows.readEntries',
    fetchBlobLines: 'roomWorkflows.fetchBlobLines',
    listAudit: 'roomWorkflows.listAudit',
    readAudit: 'roomWorkflows.readAudit',
  },
  commands: {
    change: 'roomWorkflows.change',
  },
});
