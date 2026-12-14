import {sha256HexSync} from '@nestos/common';
import {compileToolInput} from '@nestos/tools/contracts';
import * as swarm from '@nestos/llm-swarm';
import type {BlackboardEntry, NodeInvocation, RunnableNode, SubPlanSpec} from '@nestos/llm-swarm/contracts';

export {scatterItems,scatterOutcome} from '@nestos/llm-swarm';

type Gate=Extract<RunnableNode['executor'],{nodeKind:'deterministic_gate'}>;
export const validateWorkflowGate=(gate:Gate)=>swarm.validateWorkflowGate(gate,compileToolInput);
export const evaluateWorkflowGate=(gate:Gate,entries:readonly BlackboardEntry[],producers:readonly string[]=[])=>
    swarm.evaluateWorkflowGate(gate,entries,compileToolInput,producers);
export const expandSavedSubplans=(plan:SubPlanSpec,lookup:(id:string)=>SubPlanSpec)=>swarm.expandSavedSubplans(plan,lookup,sha256HexSync);
export const insertWorkflowSubplan=(plan:SubPlanSpec,node:RunnableNode,child:SubPlanSpec,id:string)=>
    swarm.insertWorkflowSubplan(plan,node,child,id,sha256HexSync);
export const reduceWorkflowBoards=(rows:readonly BlackboardEntry[],row:NodeInvocation)=>
    swarm.reduceWorkflowBoards(rows,row,sha256HexSync,new Date().toISOString());
export const validateWorkflowAcceptance=(node:RunnableNode,sender:NodeInvocation,entries:readonly BlackboardEntry[],visible:readonly BlackboardEntry[])=>
    swarm.validateWorkflowAcceptance(node,sender,entries,visible,sha256HexSync,compileToolInput);
