import {describe,it,expect,vi} from 'vitest';
import {getLogger} from '@nestos/common';
import {readPlanningChannel} from '../src/run/planning-channel';
import type {PromptJournal} from '../src/run/prompt-bundle';

function fixture() {
    const data=new Map<string,unknown>();
    const journal:PromptJournal={get:async <T>(key:string)=>structuredClone(data.get(key)) as T|undefined,
        update:async <T>(key:string,change:(old:T|undefined)=>T)=>{const value=change(structuredClone(data.get(key)) as T|undefined);data.set(key,structuredClone(value));return value;}};
    const origin=(turnId:string)=>({sessionId:'s',turnId,operationId:'op-'+turnId,revision:1});
    const envelope={messages:[] as any[],execution:{...origin('q'),status:'completed'}};
    const acks=new Map<string,unknown>();
    const remote={sessionChannel:vi.fn(async (_p:string,op:string,input:Record<string,unknown>)=>{
        if(op==='messages')return structuredClone(envelope);
        if(op==='acknowledge'){const key=String(input.id),old=acks.get(key);if(old&&JSON.stringify(old)!==JSON.stringify(input.ack))throw Error('ACK_CHANGED');acks.set(key,input.ack);return {};}
        throw Error('BAD_OPERATION');
    })};
    const report=(id:string,type:string,turnId:string,extra:object={})=>envelope.messages.push({id,origin:origin(turnId),message:{type,content:'report',...extra}});
    const read=()=>readPlanningChannel(remote as any,'p','scope',journal);
    return {journal,envelope,remote,origin,report,read,acks};
}
describe('planning conversation reports',()=>{
    it('keeps clarification across reads and restart, then accepts the same session after a new answer turn completes',async()=>{
        const f=fixture();f.report('question','clarification','q');
        expect(await f.read()).toMatchObject({state:'clarification'});
        expect(await readPlanningChannel(f.remote as any,'p','scope',f.journal)).toMatchObject({state:'clarification'});
        f.report('answer','resolved','a',{replyTo:'question'});
        f.report('final','result','a',{payload:{ready:true,reason:'Confirmed scope',dependencies:[]}});
        f.envelope.execution={...f.origin('a'),status:'running'};
        expect(await f.read()).toEqual({state:'running'});
        f.envelope.execution.status='completed';
        expect(await f.read()).toMatchObject({state:'succeeded',output:{ready:true}});
        expect(await f.read()).toMatchObject({state:'succeeded'});
        expect(f.acks.get('final')).toMatchObject({status:'validated'});
    });
    it('rejects same-turn self-resolution and premature results without preventing a corrected later report',async()=>{
        const f=fixture();f.report('question','clarification','q');f.report('fake','resolved','q',{replyTo:'question'});
        f.report('early','result','q',{payload:{ready:true}});
        expect(await f.read()).toMatchObject({state:'clarification'});
        expect(f.acks.get('fake')).toMatchObject({code:'PLANNING_REPLY_UNVERIFIED'});
        expect(f.acks.get('early')).toMatchObject({code:'PLANNING_CLARIFICATION_UNRESOLVED'});
        f.report('real','resolved','a',{replyTo:'question'});f.envelope.execution={...f.origin('a'),status:'running'};
        expect(await f.read()).toEqual({state:'running'});
        f.report('corrected','result','a',{payload:{ready:true,reason:'Scope',dependencies:[]}});f.envelope.execution.status='completed';
        expect(await f.read()).toMatchObject({state:'succeeded'});
    });
    it('identifies every unresolved historical report and acknowledges resolutions',async()=>{
        const f=fixture();f.report('legacy','result','q',{payload:{ready:false,reason:'Scope'}});
        f.report('new-question','clarification','q');await f.read();
        f.report('new-answer','resolved','a',{replyTo:'new-question'});
        f.report('early','result','a',{payload:{ready:true}});f.envelope.execution={...f.origin('a'),status:'completed'};
        expect(await f.read()).toMatchObject({state:'clarification'});
        expect(f.acks.get('early')).toMatchObject({code:'PLANNING_CLARIFICATION_UNRESOLVED',pendingQuestionIds:['legacy']});
        expect(f.acks.get('new-answer')).toMatchObject({status:'validated'});
        f.report('old-answer','resolved','b',{replyTo:'legacy'});f.report('final','result','b',{payload:{ready:true,reason:'Confirmed',dependencies:[]}});
        f.envelope.execution={...f.origin('b'),status:'completed'};
        expect(await f.read()).toMatchObject({state:'succeeded'});
        // A later conversational turn cannot erase already validated planning evidence.
        f.envelope.execution={...f.origin('later'),status:'running'};
        expect(await f.read()).toMatchObject({state:'succeeded'});
    });
    it('does not accept a final result without trusted publication origin',async()=>{
        const f=fixture();f.envelope.messages.push({id:'x',message:{type:'result',content:'ok',payload:{ready:true}}});
        expect(await f.read()).toEqual({state:'unknown',code:'PLANNING_RESULT_UNVERIFIED'});
    });
    it('freezes legacy ready:false as a question without rewriting its original final result',async()=>{
        const f=fixture();f.envelope.messages.push({id:'old',message:{type:'result',content:'question',payload:{ready:false}}});
        expect(await f.read()).toMatchObject({state:'clarification'});
        f.envelope.execution={...f.origin('a'),status:'completed'};
        f.report('resolved','resolved','a',{replyTo:'old'});f.report('final','result','a',{payload:{ready:true}});
        expect(await f.read()).toMatchObject({state:'succeeded'});
    });
    it('rejects changed or missing publications and competing final results',async()=>{
        const f=fixture();f.report('q','clarification','q');await f.read();
        f.envelope.messages[0].message.content='changed';await expect(f.read()).rejects.toMatchObject({code:'CHANNEL_MESSAGE_CHANGED'});
        f.envelope.messages=[];await expect(f.read()).rejects.toMatchObject({code:'CHANNEL_MESSAGE_MISSING'});
        const g=fixture();g.report('a','result','q',{payload:{ready:true}});g.report('b','result','q',{payload:{ready:true}});
        await expect(g.read()).rejects.toMatchObject({code:'CHANNEL_RESULT_INVALID'});
    });
    it('retries acknowledgement after an uncertain response without losing the report',async()=>{
        const f=fixture();f.report('q','clarification','q');
        const normal=f.remote.sessionChannel.getMockImplementation()!;
        let once=true;f.remote.sessionChannel.mockImplementation(async(...args)=>{const result=await normal(...args);if(args[1]==='acknowledge'&&once){once=false;throw Error('NETWORK');}return result;});
        await expect(f.read()).rejects.toThrow('NETWORK');
        expect(await f.read()).toMatchObject({state:'clarification'});
    });
});

it('rejects a host-invalid delivery plan before acknowledging or freezing success',async()=>{
 const f=fixture();f.report('invalid','result','q',{payload:{ready:true}});
 const validate=()=>{throw Object.assign(new Error('Missing release'),{code:'DELIVERY_CHAIN_INVALID'});};
 expect(await readPlanningChannel(f.remote as any,'p','scope',f.journal,validate)).toMatchObject({state:'clarification'});
 expect(f.acks.get('invalid')).toEqual({status:'rejected',code:'DELIVERY_CHAIN_INVALID'});
 f.report('corrected','result','q',{payload:{ready:true,reason:'One release'}});
 expect(await f.read()).toMatchObject({state:'succeeded',output:{reason:'One release'}});
});

it('keeps a reported error recoverable across turns until linked resolution and a validated result',async()=>{
 const f=fixture();f.report('error','error','q');
 expect(await f.read()).toMatchObject({state:'blocked',code:'PLANNING_ERROR_REPORTED'});
 f.report('progress','progress','a');f.report('early','result','a',{payload:{ready:true}});
 expect(await f.read()).toMatchObject({state:'blocked'});
 expect(f.acks.get('early')).toMatchObject({code:'PLANNING_ISSUES_UNRESOLVED'});
 f.report('fixed','resolved','a',{replyTo:'error'});f.envelope.execution={...f.origin('a'),status:'running'};
 expect(await f.read()).toEqual({state:'running'});
 f.report('result','result','a',{payload:{ready:true,reason:'Environment checked',dependencies:[]}});
 f.envelope.execution={...f.origin('a'),status:'completed'};
 expect(await f.read()).toMatchObject({state:'succeeded'});
});
it('allows checked same-turn error recovery but preserves real execution failure',async()=>{
 const f=fixture();f.report('error','error','q');f.report('fixed','resolved','q',{replyTo:'error'});f.envelope.execution.status='running';
 expect(await f.read()).toEqual({state:'running'});
 f.envelope.execution.status='failed';
 expect(await f.read()).toMatchObject({state:'failed',code:'PLANNING_EXECUTION_FAILED'});
});

it('projects the reported binary handler for blocked planning and defaults undeclared errors to parent',async()=>{
 const f=fixture();f.report('error','error','q',{payload:{handler:'self'}});
 expect(await f.read()).toMatchObject({state:'blocked',handler:'self'});
 f.report('external','error','q',{payload:{handler:'parent'}});expect(await f.read()).toMatchObject({handler:'parent'});
 const old=fixture();old.report('legacy','error','q');expect(await old.read()).toMatchObject({handler:'parent'});
 const invalid=fixture();invalid.report('bad','error','q',{payload:{handler:'administrator'}});await expect(invalid.read()).rejects.toMatchObject({code:'PLANNING_HANDLER_INVALID'});
});

it('settles a completed empty planning channel and deduplicates safe diagnostics across restart',async()=>{
 const f=fixture(),warn=vi.spyOn(getLogger(),'warn').mockImplementation(()=>{});
 try {
  expect(await f.read()).toMatchObject({state:'blocked',code:'PLANNING_RESULT_MISSING',handler:'self'});
  expect(await readPlanningChannel(f.remote as any,'p','scope',f.journal)).toMatchObject({state:'blocked',code:'PLANNING_RESULT_MISSING',handler:'self'});
  const logs=warn.mock.calls.filter(args=>JSON.stringify(args).includes('planning.result.missing'));
  expect(logs).toHaveLength(1);
  expect(JSON.stringify(logs)).toContain('op-q');
  expect(JSON.stringify(logs)).toContain('messageCount');
  expect(f.acks.size).toBe(0);
 } finally {warn.mockRestore();}
});

it('keeps active and unverified executions distinct from missing completed results',async()=>{
 const f=fixture();f.envelope.execution.status='running';expect(await f.read()).toEqual({state:'running'});
 f.envelope.execution={...f.origin('q'),status:'completed',operationId:''};
 expect(await f.read()).toEqual({state:'unknown',code:'PLANNING_EXECUTION_UNVERIFIED'});
 f.envelope.execution={...f.origin('q'),status:'failed'};
 expect(await f.read()).toEqual({state:'failed',code:'PLANNING_EXECUTION_FAILED'});
 f.envelope.execution.status='cancelled';expect(await f.read()).toEqual({state:'cancelled',code:'PLANNING_EXECUTION_CANCELLED'});
});

it('treats completed progress-only and resolved-only turns as missing results without leaking report content',async()=>{
 const f=fixture(),warn=vi.spyOn(getLogger(),'warn').mockImplementation(()=>{});
 try {
  f.report('private','progress','q',{content:'PRIVATE REPORT BODY'});
  expect(await f.read()).toMatchObject({state:'blocked',code:'PLANNING_RESULT_MISSING',handler:'self'});
  expect(JSON.stringify(warn.mock.calls)).not.toContain('PRIVATE REPORT BODY');
  const g=fixture();g.report('question','clarification','q');expect(await g.read()).toMatchObject({state:'clarification'});
  g.report('answer','resolved','a',{replyTo:'question'});g.envelope.execution={...g.origin('a'),status:'completed'};
  expect(await g.read()).toMatchObject({state:'blocked',code:'PLANNING_RESULT_MISSING',handler:'self'});
  g.report('result','result','a',{payload:{ready:true,reason:'Recovered',dependencies:[]}});
  expect(await g.read()).toMatchObject({state:'succeeded'});
 } finally {warn.mockRestore();}
});

it('identifies only a completed native turn with exclusively self-handled errors for recovery',async()=>{
    const f=fixture();f.report('issue','error','q',{payload:{handler:'self'}});
    f.envelope.execution.status='running';expect((await f.read())?.recoveryOrigin).toBeUndefined();
    f.envelope.execution.status='completed';
    expect((await f.read())?.recoveryOrigin).toEqual({sessionId:'s',turnId:'q',operationId:'op-q'});
    f.envelope.execution.sessionId='other';expect((await f.read())?.recoveryOrigin).toBeUndefined();
    f.envelope.execution.sessionId='s';f.report('question','clarification','q',{payload:{handler:'self'}});
    const pending=await f.read();expect(pending).toMatchObject({handler:'parent'});expect(pending?.recoveryOrigin).toBeUndefined();
    const empty=fixture();expect((await empty.read())?.recoveryOrigin).toEqual({sessionId:'s',turnId:'q',operationId:'op-q'});
});

it('never accepts another operation in the same turn and checkpoints the verified acknowledgement once',async()=>{
    const f=fixture();f.report('done','result','q',{payload:{ready:true}});
    f.envelope.execution.operationId='other-operation';
    expect(await f.read()).toMatchObject({state:'unknown',code:'PLANNING_RESULT_UNVERIFIED'});
    expect(f.acks.size).toBe(0);
    f.envelope.execution.operationId='op-q';
    expect(await f.read()).toMatchObject({state:'succeeded'});
    expect(await f.read()).toMatchObject({state:'succeeded'});
    expect(f.remote.sessionChannel.mock.calls.filter(row=>row[1]==='acknowledge')).toHaveLength(1);
});
