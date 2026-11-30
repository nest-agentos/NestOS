const string={type:'string'};
const projectIds={type:'array',items:string,minItems:1,maxItems:16};

export const decisionCreationMethods={
    status:{description:'Read this draft, confirmation and available actions.',inputSchema:object({})},
    propose:{description:'Preview a decision for the preselected projects. This creates no decision or tasks.',inputSchema:object({
        id:string,title:string,content:string,rationale:string,projectIds,
        verificationMode:{enum:['build-cleanup','release','quick','full','build','source'],description:'Defaults to merge, build and cleanup. Choose release, quick or full only when deployment is requested.'},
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
