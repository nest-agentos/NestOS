import {verifyProjectBatch,type ProjectVerificationProvider} from '@nestos/project-verification';
import type {RuntimeVerificationRequest} from '@nestos/app-contracts/services';

export function verifySoftwareBatch(provider:ProjectVerificationProvider,request:RuntimeVerificationRequest,signal:AbortSignal) {
    return verifyProjectBatch(provider,request,signal,check=>declaredCases(check.instructions));
}
function declaredCases(text:string):string[]|undefined {
    const ids=new Set<string>();
    let fence:string|undefined;
    for(const line of text.split(/\r?\n/)){
        const delimiter=/^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
        if(delimiter){if(!fence)fence=delimiter;else if(delimiter.startsWith(fence))fence=undefined;continue;}
        if(fence)continue;
        const declaration=/^\s{0,3}(?:[-*]\s+)?(?:acceptance-cases|验收用例)\s*[:：]\s*(.*)$/i.exec(line);
        if(!declaration)continue;
        const values=declaration[1].trim().split(/[\s,，、]+/);
        if(values.length>16)return;
        for(const id of values)ids.add(id);
    }
    return [...ids];
}
