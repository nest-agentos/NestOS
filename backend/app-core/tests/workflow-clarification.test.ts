import {expect,it,vi} from 'vitest';
import type {BlackboardEntry} from '@nestos/app-contracts/services';
import type {ToolCall} from '@nestos/llm-context';
import {clarificationSources,groundedFinding} from '../src/rooms/workflow-clarification-sources';
import {invokeWorkflowTool,parseClarification,type WorkflowTurn} from '../src/rooms/workflow-tools';

const blobSha='a'.repeat(64);
const entry={entryId:'input-1',title:'trace.log',kind:'evidence',status:'active',
    provenance:{nodeId:'$input',sourceBlobShas:[blobSha]}} as BlackboardEntry;
const source={entryId:entry.entryId,startLine:305,endLine:307};
const request={targetNodeId:'upstream',question:'timeout?',budgetCap:1200,source};
function call(args:unknown,name='request_clarification'):ToolCall {
    return {id:'call',type:'function',function:{name,arguments:JSON.stringify(args)}};
}

function fixture() {
    const readLines=vi.fn(()=>({startLine:305,lines:['begin','timeout 90','end']}));
    const verifyEntries=vi.fn();
    const db={readLines,verifyEntries,board:{read:()=>[{entry}]}};
    const turn={db,row:{invocationId:'consumer'},node:{executor:{nodeKind:'swarm_room',allowedTools:['search_logs']}}};
    return {readLines,verifyEntries,turn:turn as unknown as WorkflowTurn};
}

it('reads only the requested upstream window and anchors the quote at the original line number',()=>{
    const {turn,readLines}=fixture();
    const {source,question,budgetCap}=parseClarification(call(request));
    const records=clarificationSources(turn,[entry],new Set(),question,budgetCap,source);
    expect(readLines).toHaveBeenCalledExactlyOnceWith('consumer',blobSha,305,307);
    const answer=JSON.stringify({entryId:entry.entryId,quote:'timeout 90\nend'});
    expect(groundedFinding(answer,records,question)).toMatchObject({kind:'evidence',
        lines:[{entryId:entry.entryId,blobSha,startLine:306,endLine:307}]});
    const fabricated=JSON.stringify({entryId:entry.entryId,quote:'timeout 900'});
    expect(groundedFinding(fabricated,records,question).kind).toBe('open_question');
});

it('rejects stale sources and invalid windows without falling back to other files',()=>{
    const {turn,readLines}=fixture();
    const read=(file:BlackboardEntry)=>clarificationSources(turn,[file],new Set(),'timeout?',1200,source);
    expect(()=>read({...entry,status:'superseded'})).toThrow('WORKFLOW_SOURCE_NOT_FOUND');
    expect(()=>read({...entry,entryId:'other'})).toThrow('WORKFLOW_SOURCE_NOT_FOUND');
    expect(readLines).not.toHaveBeenCalled();
    for (const endLine of [304,505]) {
        expect(()=>parseClarification(call({...request,source:{...source,endLine}}))).toThrow('BLOB_LINE_RANGE');
    }
    expect(parseClarification(call({...request,source:{...source,endLine:504}})).source?.endLine).toBe(504);
    expect(()=>clarificationSources(turn,[entry],new Set(),'timeout?',500,source)).toThrow('CLARIFICATION_BUDGET_EXCEEDED');
});

it('searches pinned log windows with absolute locations and records the correct read receipt',()=>{
    const {turn,readLines,verifyEntries}=fixture();
    const input=call({query:'timeout',path:entry.title,startLine:305,endLine:307},'search_logs');
    const result=invokeWorkflowTool(turn,'operation',input);
    expect(readLines).toHaveBeenCalledExactlyOnceWith('consumer',blobSha,305,307,true);
    expect(verifyEntries).toHaveBeenCalledExactlyOnceWith('consumer',[entry.entryId]);
    expect(result).toMatchObject({entryId:entry.entryId,blobSha,lines:[{line:306,text:'timeout 90'}]});
});
