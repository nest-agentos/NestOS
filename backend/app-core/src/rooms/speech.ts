import {createModuleLogger} from '@nestos/common';
import type {RoomMessage,RoomScope} from '@nestos/app-contracts/services';
import type {TaskHandle} from '@nestos/durable-kernel';
import {roomExecutionSession} from './execution-session';
import {modelSpeech,readReply} from './rules';
import type {RoomRecord} from './store';
import {roomErrorCode} from './turn-result';

const log=createModuleLogger('room-speech');
const maxRawLength=24_000;
const textField=/^\s*(?:```(?:json)?\s*)?\{\s*"text"\s*:\s*"/i;
const jsonStringPrefix=/^(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[\da-f]{4}))*/i;

export function partialSpeech(raw:string):string {
    const header=raw.match(textField)?.[0];
    if (!header) return '';
    const encoded=raw.slice(header.length).match(jsonStringPrefix)![0];
    const text=JSON.parse('"'+encoded+'"') as string;
    if (/^\s*(?:\[\s*(?:\{|$)|\{\s*(?:"|$))/.test(text)) return '';
    const safe=modelSpeech(text).replace(/<[|｜]*(?:D(?:S(?:M(?:L)?)?)?)?[|｜]*$/,'');
    return safe.slice(0,6000);
}

interface Draft {taskId:string; sequence:number; raw:string; text:string}
interface Feed {operationId:string; turn:number; drafts:Map<string,Draft>; announcedAt:number}
type Notice=(scope:RoomScope,key:string)=>void;

/** Projects current task deltas without adding them to the room transcript. */
export class RoomSpeech {
    private readonly feeds=new Map<string,Feed>();
    constructor(private readonly notify:Notice) {}

    async capture(scope:RoomScope,turn:number,messageId:string,task:Pick<TaskHandle,'id'|'readEvents'>):Promise<void> {
        const feed=this.feed(scope,turn);
        const prior=feed.drafts.get(messageId);
        const draft=prior?.taskId===task.id ? prior : {taskId:task.id,sequence:0,raw:'',text:''};
        feed.drafts.set(messageId,draft);
        if (draft.raw.length>=maxRawLength) return;
        const started=performance.now();
        try {
            const page=await task.readEvents({afterSequence:draft.sequence,limit:128});
            draft.sequence=page.nextAfterSequence ?? page.throughSequence;
            draft.raw=(draft.raw+page.items.map(contentDelta).join('')).slice(0,maxRawLength);
            const text=partialSpeech(draft.raw), changed=text!==(prior?.text ?? '');
            draft.text=text;
            if (changed && Date.now()-feed.announcedAt>=650) {
                feed.announcedAt=Date.now();
                this.notify(scope,task.id+'-'+draft.sequence);
            }
        } catch (error) {
            log.warn('room.speech', {operationId:scope.operationId, taskId:task.id, stage:'read', result:'failure',
                code:roomErrorCode(error), durationMs:Math.round(performance.now()-started)});
        }
    }

    settled(scope:RoomScope,turn:number,revision:number,clear=true):void {
        if (clear) this.discard(scope,turn);
        this.notify(scope,'room-revision-'+revision);
    }

    discard(scope:RoomScope,turn?:number):void {
        const key=roomExecutionSession(scope), feed=this.feeds.get(key);
        if (feed?.operationId===scope.operationId && (turn===undefined || feed.turn===turn)) this.feeds.delete(key);
    }

    live(scope:RoomScope,room:RoomRecord):RoomMessage[] {
        const active=room.active;
        if (!active || room.reason!=='running') return [];
        const feed=this.feeds.get(roomExecutionSession(scope));
        const drafts=feed?.operationId===active.id && feed.turn===room.turns?feed.drafts:undefined;
        const batch=active.synthesizing?undefined:active.batch;
        if (!batch) return liveMessage(drafts,`${active.id}-${room.turns+1}`,active.speaker);
        return batch.plan?.entries.flatMap((entry,index)=>{
            const id=`${active.id}-${room.turns+index+1}`, result=batch.results?.[entry.id];
            if (!result) return liveMessage(drafts,id,entry.speaker);
            const text=result.text && readReply(result.text,entry.speaker).text;
            return text && result.reason!=='unverified'?[{id,speaker:entry.speaker,text}]:[];
        }) ?? [];
    }

    private feed(scope:RoomScope,turn:number):Feed {
        const key=roomExecutionSession(scope), prior=this.feeds.get(key);
        if (prior?.operationId===scope.operationId && prior.turn===turn) return prior;
        const feed={operationId:scope.operationId,turn,drafts:new Map<string,Draft>(),announcedAt:0};
        this.feeds.set(key,feed);
        return feed;
    }
}

function liveMessage(drafts:Map<string,Draft>|undefined,id:string,speaker:string):RoomMessage[] {
    const text=drafts?.get(id)?.text;
    return text?[{id,speaker,text}]:[];
}

function contentDelta(event:{type:string;payload?:unknown}):string {
    if (event.type!=='agent.event') return '';
    const payload=event.payload as {type?:unknown;delta?:unknown}|undefined;
    return payload?.type==='stream:content' && typeof payload.delta==='string'?payload.delta:'';
}
