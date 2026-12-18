import type {OutputContract,SwarmTaskChoice} from '@nestos/app-contracts/services';

const text={type:'string',minLength:1};
const work={type:'object',required:['id','title','responsibility','acceptance','dependsOn','assignee'],properties:{
    id:text,title:text,responsibility:text,acceptance:text,dependsOn:{type:'array',items:text},
    assignee:{type:'object',required:['kind','id'],properties:{kind:{type:'string',enum:['human','agent','service']},id:text}},
}};

export function swarmContract(purpose:SwarmTaskChoice['purpose']):OutputContract|undefined{
    if(purpose==='research')return;
    if(purpose==='review')return {contractId:'kanban.review',version:1,slots:[
        {slotId:'assessment',kind:'decision',minimumCount:1,evidence:'original_lines'},
    ]};
    const schema={type:'object',required:['schema','id','revision','sealed','items'],properties:{
        schema:{type:'string',enum:['kanban.plan/1']},id:text,revision:{type:'integer',minimum:1},
        sealed:{type:'boolean',const:false},items:{type:'array',minItems:1,maxItems:50,items:work},
    }};
    return {contractId:'kanban.plan',version:1,slots:[{slotId:'plan',kind:'decision',minimumCount:1,schema}]};
}
