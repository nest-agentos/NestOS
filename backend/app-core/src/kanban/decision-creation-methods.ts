const string={type:'string'};
const projectIds={type:'array',items:string,minItems:1,maxItems:16};

export const decisionCreationMethods={
    status:{description:'Read this draft, confirmation and available actions.',inputSchema:object({})},
    propose:{description:'Preview a decision for the preselected projects. This creates no decision or tasks.',inputSchema:object({
        id:string,title:string,content:string,rationale:string,projectIds,
        verificationMode:{enum:['build-cleanup','gated-release','release','quick','full','build','source'],description:'Defaults to merge, build and cleanup. Choose gated-release for separate merge and deployment approvals. Only use deployment modes when deployment is requested.'},
        dependsOn:{type:'array',maxItems:16,items:object({boardId:string,recordId:string,requires:{enum:['source','verification']}},['boardId','recordId'])},
    },['id','title','content','rationale','projectIds'])},
    confirm:{description:'Create after the real user sends the exact confirmation for the current preview. If other messages intervened, show versionedConfirmation from propose or status and wait for the user to send it. Never supply user confirmation yourself.',inputSchema:object({proposalDigest:string},['proposalDigest'])},
} as const;

function object(properties:Record<string,unknown>,required:string[]=[]):Record<string,unknown> {
    return {type:'object',properties,required,additionalProperties:false};
}

export function decisionCreationContext(confirmText:string) {
    return {
        requestMethod:'kanban.invoke',pluginId:'decisions',methods:decisionCreationMethods,
        initialState:'empty draft',defaultVerificationMode:'build-cleanup',confirmText,
        relatedDecisions:{method:'search',input:{query:'<relevant decision title or terms>'}},
    };
}

export function decisionPromptContext(confirmText: string, entry: string) {
    const full = decisionCreationContext(confirmText);
    const {methods, ...commands} = full;
    const progressive = entry.includes('`decision-preview`') && entry.includes('`decision-confirm`');
    const request = 'Call session_request({id, method: "kanban.invoke", params: {pluginId, method, input}}). Use a fresh stable request ID for each new operation and the same ID to reconcile its receipt.';
    return {commands: progressive ? commands : full, sections: {
        'decision-preview': {request, pluginId: commands.pluginId, method: 'propose', ...methods.propose,
            next: 'Use the selected project IDs from context. Yield on pending/mustYield and read session_response when resumed. On success, show the latest preview, delivery mode, schedule or manual start, any returned modules, and the exact confirmation phrase. Preview changed scope again before asking for approval.'},
        'decision-confirm': {request, pluginId: commands.pluginId, method: 'confirm', ...methods.confirm,
            recovery: {method: 'status', ...methods.status},
            next: 'Use the proposalDigest from that preview. Yield on pending/mustYield and read session_response when resumed. Report the decision and execution receipt only on status=ok.'},
    }};
}
