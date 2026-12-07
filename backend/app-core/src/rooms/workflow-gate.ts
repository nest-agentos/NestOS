import {compileToolInput} from '@nestos/tools/contracts';
import type {BlackboardEntry,RunnableNode} from '@nestos/app-contracts/services';
import {fail} from './rules';

type Gate=Extract<RunnableNode['executor'],{nodeKind:'deterministic_gate'}>;

export function validateWorkflowGate(gate:Gate) {
    if (gate.registeredGateId==='json-schema') {
        if (!gate.entryId || !gate.schema || typeof gate.schema!=='object') return fail('INVALID_GATE_SCHEMA');
        try {compileToolInput(gate.schema);} catch {return fail('INVALID_GATE_SCHEMA');}
    } else if (!['subplan-entry','evidence-present','no-disputes'].includes(gate.registeredGateId)) return fail('WORKFLOW_GATE_NOT_FOUND');
}

export function evaluateWorkflowGate(gate:Gate,entries:readonly BlackboardEntry[]) {
    validateWorkflowGate(gate);
    if (gate.registeredGateId==='subplan-entry') return true;
    if (gate.registeredGateId==='no-disputes') return !entries.some(e=>e.status==='disputed');
    const active=entries.filter(e=>e.status==='active');
    if (gate.registeredGateId==='evidence-present') return active.some(e=>e.kind==='evidence');
    const entry=active.find(e=>e.entryId===gate.entryId);
    if (!entry) return false;
    try {return compileToolInput(gate.schema!).safeParse(JSON.parse(entry.body)).success;}
    catch {return false;}
}
