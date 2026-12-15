import {sha256HexSync} from '@nestos/common';
import type {LocalApplicationServices} from '@nestos/app-contracts/services';
import {resolveTextModel} from '../configuration/text-generation';

const fail=(code:string)=>Object.assign(new Error(code),{code});
const hash=(data:unknown)=>sha256HexSync(JSON.stringify(data));
export type MaterialPins={snapshotDigest:string;members:string[]};
type Slice={index:number;offset:number;count:number};

export function assertPins(plan:MaterialPins & {total:number}) {
    const {members,total,snapshotDigest}=plan;
    if(!/^[a-f0-9]{64}$/.test(snapshotDigest)||!Array.isArray(members)||members.length!==total
        ||new Set(members).size!==total||members.some(id=>!/^[a-f0-9]{64}$/.test(id)))
        throw fail('SESSION_BATCH_MEMBERS_CHANGED');
}

export function shardDigest(pins:MaterialPins,group:Slice) {
    const {offset,count,index}=group;
    return hash(['analysis.shard.v1',pins.snapshotDigest,index,pins.members.slice(offset,offset+count)]);
}

export function verifyShard(pins:MaterialPins,group:Slice & {shardDigest:string}) {
    if(shardDigest(pins,group)!==group.shardDigest)throw fail('SESSION_BATCH_MEMBERS_CHANGED');
}

export async function analysisModel(services:LocalApplicationServices,sessionId:string,expected?:string) {
    const settings=await services.sessionRepository.getSessionSettings(sessionId);
    const {connection,model,provider}=await resolveTextModel(services.agentService,settings.connectionId,settings.modelId);
    const destination=hash(['analysis.chat.v1',connection.id,model.id,provider.id,provider.implementation,
        connection.baseURL??provider.baseURL,connection.protocol]);
    if(expected!==undefined&&destination!==expected)throw fail('SESSION_BATCH_MODEL_CHANGED');
    return {connectionId:connection.id,modelId:model.id,destination};
}
