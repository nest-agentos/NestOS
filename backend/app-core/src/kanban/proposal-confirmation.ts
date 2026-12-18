import {sha256HexSync} from '@nestos/common';
import {requireValue} from './validation';

export const CONFIRMATION_TTL_MS=15*60*1000;
export const proposalDigest=(value:unknown)=>sha256HexSync(JSON.stringify(value));

export class ProposalConfirmationService {
    freeze<T extends object>(payload:T,actor:string,requestId:string,expiresAt=Date.now()+CONFIRMATION_TTL_MS) {
        const frozen=structuredClone({...payload,actor,requestId,expiresAt});
        return {...frozen,digest:proposalDigest(frozen)};
    }
    check<T extends {actor:string;expiresAt:number;digest:string}>(proposal:T,actor:string,digest:string) {
        const {digest:saved,...payload}=proposal;
        requireValue(proposal.actor===actor,'HANDOFF_UNAUTHORIZED');
        requireValue(saved===digest&&proposalDigest(payload)===saved,'HANDOFF_CHANGED');
        requireValue(proposal.expiresAt>Date.now()&&proposal.expiresAt<=Date.now()+CONFIRMATION_TTL_MS,'HANDOFF_EXPIRED');
    }
}
