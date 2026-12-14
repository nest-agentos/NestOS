import type {BlackboardEntry,WorkflowCitationLines} from '@nestos/app-contracts/services';
import type {ClarificationSource,WorkflowTurn} from './workflow-tools';
import {fail} from './rules';
import {estimateRoomTokens} from './token-estimate';

interface Source {id:string;title:string;body:string;blobSha?:string;startLine?:number}
interface Finding {kind:'evidence'|'open_question';body:string;ids:string[];lines:WorkflowCitationLines[]}

function selectedWindow(turn:WorkflowTurn,files:BlackboardEntry[],selection:ClarificationSource,available:number) {
    const {entryId,startLine,endLine}=selection;
    const file=files.find(e=>e.entryId===entryId);
    const blobSha=file?.provenance.sourceBlobShas?.[0];
    if (!file || !blobSha) return fail('WORKFLOW_SOURCE_NOT_FOUND');
    const {lines}=turn.db.readLines(turn.row.invocationId,blobSha,startLine,endLine);
    const item={id:file.entryId,title:file.title,blobSha,startLine,body:lines.join('\n')};
    if (estimateRoomTokens(JSON.stringify(item))>available) return fail('CLARIFICATION_BUDGET_EXCEEDED');
    return [item];
}

export function clarificationSources(turn:WorkflowTurn,entries:BlackboardEntry[],upstream:Set<string>,
    question:string,cap:number,selection?:ClarificationSource) {
    const source:Source[]=[];
    let available=Math.max(0,cap-512-estimateRoomTokens(question));
    const append=(item:Source)=>{
        const tokens=estimateRoomTokens(JSON.stringify(item))+1;
        if (item.body.trim() && tokens<=available) {source.push(item);available-=tokens;}
    };
    const files=entries.filter(e=>e.kind==='evidence' && e.status==='active' && e.provenance.nodeId==='$input' && e.provenance.sourceBlobShas?.length);
    if (selection) return selectedWindow(turn,files,selection,available);
    const relevant=(e:BlackboardEntry)=>question.toLowerCase().includes(e.title.split('/').at(-1)!.toLowerCase());
    for (const file of files.sort((a,b)=>Number(relevant(b))-Number(relevant(a)))) {
        if (available<128) break;
        const blobSha=file.provenance.sourceBlobShas![0]!;
        const page=turn.db.readLines(turn.row.invocationId,blobSha,1,200,true);
        for (let i=0;i<page.lines.length;i+=8)
            append({id:file.entryId,title:file.title,blobSha,startLine:page.startLine+i,body:page.lines.slice(i,i+8).join('\n')});
    }
    for (const entry of entries.filter(e=>upstream.has(e.entryId) && e.kind==='evidence'))
        append({id:entry.entryId,title:entry.title,body:entry.body});
    return source;
}

export function groundedFinding(content:string,records:Source[],question:string):Finding {
    const missing:Finding={kind:'open_question',body:question,ids:[],lines:[]};
    let parsed:unknown;
    try {parsed=JSON.parse(content);} catch {return missing;}
    if (!parsed || typeof parsed!=='object' || !('entryId' in parsed) || !('quote' in parsed)) return missing;
    const {quote,entryId}=parsed;
    if (typeof quote!=='string' || !quote.trim() || quote.length>4096) return missing;
    const source=records.find(r=>r.id===entryId && r.body.includes(quote));
    if (!source) return missing;
    const startLine=(source.startLine ?? 1)+source.body.slice(0,source.body.indexOf(quote)).split('\n').length-1;
    const lines=source.blobSha?[{entryId:source.id,blobSha:source.blobSha,startLine,endLine:startLine+quote.split('\n').length-1}]:[];
    return {kind:'evidence',body:quote,ids:[source.id],lines};
}
