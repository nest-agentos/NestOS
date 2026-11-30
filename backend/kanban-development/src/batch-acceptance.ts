import {sha256HexSync} from '@nestos/common';
import type {RuntimeServiceControl,RuntimeVerificationRequest,RuntimeVerificationResult,RuntimeVerificationSuite} from '@nestos/app-contracts/services';

type Provider=Pick<RuntimeServiceControl,'verificationSuite'|'verifyBatch'|'batchVerificationAvailable'>;
type Check=RuntimeVerificationRequest['checks'][number];
type Case=RuntimeVerificationSuite['cases'][number];
interface Plan {ids:string[];gap?:{code:string;cases:string[]}}
const caseId=/^[a-zA-Z0-9][\w.-]{0,79}$/;
const stableFinding=/^[\w.-]{1,128}$/;
const manual=(check:Check,code:string,evidence:string):RuntimeVerificationResult=>({id:check.id,outcome:'manual',code,evidence});

export async function verifySoftwareBatch(provider:Provider,request:RuntimeVerificationRequest,signal:AbortSignal):Promise<RuntimeVerificationResult[]> {
    const {checks,...target}=request;
    const context={signal};
    const available=await(provider.batchVerificationAvailable?.(target.serviceId,target.project)??!!provider.verifyBatch);
    if(!available||!provider.verifyBatch)return checks.map(check=>manual(check,'BATCH_VERIFICATION_RUNNER_UNAVAILABLE','check='+check.id));
    const suite=await provider.verificationSuite?.(target,context);
    if(!suite)return checks.map(check=>manual(check,'BATCH_VERIFICATION_SUITE_MISSING','check='+check.id));
    signal.throwIfAborted();
    const catalogue=validateSuite(suite);
    const baseline=suite.cases.filter(row=>row.kind==='baseline').map(row=>row.id);
    const plans=checks.map(check=>planCheck(check,suite,catalogue));
    const ids=[...new Set([...baseline,...plans.flatMap(plan=>plan.ids)])];
    const receipts=ids.length?await provider.verifyBatch({...target,suiteRevision:suite.revision,checks:ids.map(id=>({id,instructions:''}))},context):[];
    const results=caseResults(ids,receipts??[]);
    return plans.map((plan,index)=>assessCheck(checks[index],plan,baseline,results));
}

function validateSuite(suite:RuntimeVerificationSuite):Map<string,Case>{
    const cases=new Map<string,Case>();
    if(!Array.isArray(suite.cases)||suite.cases.length>256)throw invalid('BATCH_VERIFICATION_SUITE_INVALID');
    for(const row of suite.cases){
        if(!row||typeof row.id!=='string'||!caseId.test(row.id)||cases.has(row.id)
            ||!['baseline','decision','manual'].includes(row.kind))throw invalid('BATCH_VERIFICATION_SUITE_INVALID');
        cases.set(row.id,row);
    }
    return cases;
}

function planCheck(check:Check,suite:RuntimeVerificationSuite,catalogue:Map<string,Case>):Plan {
    const declared=declaredCases(check.instructions);
    const binding=suite.bindings?.[check.id];
    if(declared===undefined||binding!==undefined&&!validIds(binding))
        return {ids:[],gap:{code:'BATCH_VERIFICATION_CASES_INVALID',cases:[]}};
    const ids=[...new Set([...declared,...binding??[]])];
    if(!ids.length)return {ids:[],gap:{code:'BATCH_VERIFICATION_CASES_MISSING',cases:[]}};
    if(ids.length>16)return {ids:[],gap:{code:'BATCH_VERIFICATION_CASES_INVALID',cases:[]}};
    const unknown=ids.filter(id=>!catalogue.has(id)||catalogue.get(id)?.kind==='baseline');
    const human=ids.filter(id=>catalogue.get(id)?.kind==='manual');
    return {ids:ids.filter(id=>catalogue.get(id)?.kind==='decision'),
        gap:unknown.length?{code:'BATCH_VERIFICATION_CASES_UNAVAILABLE',cases:[...unknown,...human]}
            :human.length?{code:'BATCH_VERIFICATION_MANUAL_CASES',cases:human}:undefined};
}

function declaredCases(text:string):string[]|undefined {
    const ids:string[]=[];
    let fence:string|undefined;
    for(const line of text.split(/\r?\n/)){
        const delimiter=/^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
        if(delimiter){if(!fence)fence=delimiter;else if(delimiter.startsWith(fence))fence=undefined;continue;}
        if(fence)continue;
        const declaration=/^\s{0,3}(?:[-*]\s+)?(?:acceptance-cases|验收用例)\s*[:：]\s*(.*)$/i.exec(line);
        if(!declaration)continue;
        const values=declaration[1].trim().split(/[\s,，、]+/);
        if(!validIds(values))return;
        ids.push(...values);
    }
    return ids;
}

function validIds(value:unknown):value is string[]{
    return Array.isArray(value)&&value.length<=16&&value.every(id=>typeof id==='string'&&caseId.test(id));
}

function caseResults(ids:string[],receipts:RuntimeVerificationResult[]):Map<string,RuntimeVerificationResult>{
    const expected=new Set(ids);
    if(!Array.isArray(receipts)||!receipts.every(row=>row&&expected.delete(row.id)
        &&['passed','failed','retry','manual'].includes(row.outcome)&&typeof row.evidence==='string'
        &&row.evidence.trim()&&row.evidence.length<=4000
        &&(row.finding===undefined||row.outcome==='failed'&&typeof row.finding==='string'&&stableFinding.test(row.finding))))
        throw invalid('BATCH_VERIFICATION_RECEIPT_INVALID');
    return new Map(receipts.map(row=>[row.id,row]));
}

function assessCheck(check:Check,{ids,gap}:Plan,baseline:string[],receipts:Map<string,RuntimeVerificationResult>):RuntimeVerificationResult {
    const base=baseline.map(id=>receipts.get(id)),results=ids.map(id=>receipts.get(id));
    const evidence=['check='+check.id,...gap?.cases??[],...baseline,...ids].map(id=>{
        if(!baseline.includes(id)&&!ids.includes(id))return id;
        const receipt=receipts.get(id);
        return receipt?id+' ['+receipt.outcome+']: '+receipt.evidence.slice(0,180):id+' [missing]';
    }).join('\n').slice(0,4000);
    if([...base,...results].some(row=>row?.code&&['BATCH_VERIFICATION_PERMISSION_DENIED','EACCES','EPERM','FORBIDDEN'].includes(row.code)))
        return manual(check,'BATCH_VERIFICATION_PERMISSION_DENIED',evidence);
    if(gap)return manual(check,gap.code,evidence);
    if(base.some(row=>row?.outcome!=='passed'))
        return {id:check.id,outcome:'retry',code:'BATCH_VERIFICATION_BASELINE_INCOMPLETE',evidence};
    if(results.some(row=>!row||row.outcome==='retry'))
        return {id:check.id,outcome:'retry',code:'BATCH_VERIFICATION_INCOMPLETE',evidence};
    if(results.some(row=>row?.outcome==='manual'))return manual(check,'BATCH_VERIFICATION_MANUAL_CASES',evidence);
    const failed=results.filter(row=>row?.outcome==='failed');
    if(!failed.length)return {id:check.id,outcome:'passed',evidence};
    if(failed.length>1)return manual(check,'BATCH_VERIFICATION_MULTIPLE_FAILURES',evidence);
    if(!failed[0]?.finding)return manual(check,'BATCH_VERIFICATION_UNATTRIBUTED_FAILURE',evidence);
    const finding=sha256HexSync(JSON.stringify([failed[0].id,failed[0].finding]));
    return {id:check.id,outcome:'failed',evidence,finding};
}

function invalid(code:string):Error{return Object.assign(new Error(code),{code});}
