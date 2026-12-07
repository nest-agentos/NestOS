export interface MockTurnKey {nodeId:string; attemptSeq:number; turn:number}
interface ScriptInput {messages:Array<{role:string;content:string}>;tools?:Array<{function:{name:string}}>}
interface ScriptTool {name:string;args:object | ((input:ScriptInput)=>object)}
export interface MockTurnScript {
    match:MockTurnKey;
    assertInputContains?:string[];
    assertInputNotContains?:string[];
    emitToolCalls?:ScriptTool[];
    content?:string;
    delayMs?:number;
}
const key=(id:MockTurnKey)=>JSON.stringify([id.nodeId,id.attemptSeq,id.turn]);

/** The transport supplies actual prompts and receipts. A missed script step fails the test. */
export class ScriptedMockLLM {
    private readonly steps=new Map<string,MockTurnScript>();
    private readonly seen=new Set<string>();
    readonly calls:Array<MockTurnKey & {tools:string[]}>=[];
    constructor(script:MockTurnScript[],private readonly sleep=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms))) {
        for(const step of script) {
            if(this.steps.has(key(step.match))) throw Error('DUPLICATE_SCRIPT_STEP');
            this.steps.set(key(step.match),step);
        }
    }
    async respond(id:MockTurnKey,input:ScriptInput) {
        const k=key(id),step=this.steps.get(k);
        if (!step || this.seen.has(k)) throw Error('UNEXPECTED_SCRIPT_TURN '+k);
        const prompt=JSON.stringify(input.messages);
        for (const s of step.assertInputContains ?? []) if(!prompt.includes(s)) throw Error('REQUIRED_INPUT_MISSING '+k+' '+s);
        for (const s of step.assertInputNotContains ?? []) if(prompt.includes(s)) throw Error('FORBIDDEN_INPUT '+k);
        this.seen.add(k);
        if(step.delayMs) await this.sleep(step.delayMs);
        const tools=step.emitToolCalls ?? [];
        this.calls.push({...id,tools:tools.map(t=>t.name)});
        return {role:'assistant',content:step.content ?? null,tool_calls:tools.map((t,i)=>{
            if(!input.tools?.some(tool=>tool.function.name===t.name)) throw Error('TOOL_NOT_OFFERED '+t.name);
            return {id:'script-'+id.turn+'-'+i,type:'function',function:{name:t.name,
                arguments:JSON.stringify(typeof t.args==='function'?t.args(input):t.args)}};
        })};
    }
    assertComplete() {
        for(const id of this.steps.keys()) if(!this.seen.has(id)) throw Error('UNCONSUMED_SCRIPT_STEP '+id);
    }
}
