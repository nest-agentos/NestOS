import {sha256HexSync} from '@nestos/common';
import type {RuntimeServiceControl,RuntimeVerificationCaseReceipt,RuntimeVerificationRequest,RuntimeVerificationResult,RuntimeVerificationSuite} from '@nestos/app-contracts/services';

export type ProjectVerificationProvider=Pick<RuntimeServiceControl,'verificationSuite'|'verifyBatch'|'batchVerificationAvailable'>;
type Check=RuntimeVerificationRequest['checks'][number];
type CaseSelection=(check:Readonly<Check>)=>readonly string[]|undefined;
type Case=RuntimeVerificationSuite['cases'][number];
interface Plan {ids:string[];gap?:{code:string;cases:string[]}}
const caseId=/^[a-zA-Z0-9][\w.-]{0,79}$/;
const stableFinding=/^[\w.-]{1,128}$/;
const manual=(check:Check,code:string,evidence:string,cases?:RuntimeVerificationCaseReceipt[]):RuntimeVerificationResult=>({id:check.id,outcome:'manual',code,evidence,...(cases?.length?{cases}:{})});

export async function verifyProjectBatch(provider:ProjectVerificationProvider,request:RuntimeVerificationRequest,signal:AbortSignal,
    selectCases:CaseSelection=()=>[]):Promise<RuntimeVerificationResult[]> {
    const {checks,...target}=request;
    const context={signal};
    signal.throwIfAborted();
    const available=await(provider.batchVerificationAvailable?.(target.serviceId,target.project)??!!provider.verifyBatch);
    signal.throwIfAborted();
    if(!available||!provider.verifyBatch)return checks.map(check=>manual(check,'BATCH_VERIFICATION_RUNNER_UNAVAILABLE','check='+check.id));
    const suite=await provider.verificationSuite?.(target,context);
    if(!suite)return checks.map(check=>manual(check,'BATCH_VERIFICATION_SUITE_MISSING','check='+check.id));
    signal.throwIfAborted();
    const catalogue=validateSuite(suite);
    const baseline=suite.cases.filter(row=>row.kind==='baseline').map(row=>row.id);
    const plans=checks.map(check=>planCheck(check,suite,catalogue,selectCases));
    const ids=[...new Set([...baseline,...plans.flatMap(plan=>plan.ids)])];
    const receipts=ids.length?await provider.verifyBatch({...target,suiteRevision:suite.revision,checks:ids.map(id=>({id,instructions:''}))},context):[];
    signal.throwIfAborted();
    const results=caseResults(ids,receipts??[]);
    return plans.map((plan,index)=>assessCheck(checks[index],plan,baseline,catalogue,results));
}

function validateSuite(suite:RuntimeVerificationSuite):Map<string,Case>{
    const cases=new Map<string,Case>();
    if(!Array.isArray(suite.cases)||suite.cases.length>256)throw invalid('BATCH_VERIFICATION_SUITE_INVALID');
    for(const row of suite.cases){
        if(!row||typeof row.id!=='string'||!caseId.test(row.id)||cases.has(row.id)
            ||!['baseline','check','decision','manual'].includes(row.kind))throw invalid('BATCH_VERIFICATION_SUITE_INVALID');
        cases.set(row.id,row);
    }
    return cases;
}

function planCheck(check:Check,suite:RuntimeVerificationSuite,catalogue:Map<string,Case>,selectCases:CaseSelection):Plan {
    const declared=check.caseIds===undefined?selectCases(check):check.caseIds;
    const binding=suite.bindings&&Object.hasOwn(suite.bindings,check.id)?suite.bindings[check.id]:undefined;
    if(!validIds(declared)||binding!==undefined&&!validIds(binding))
        return {ids:[],gap:{code:'BATCH_VERIFICATION_CASES_INVALID',cases:[]}};
    const ids=[...new Set([...declared,...binding??[]])];
    if(!ids.length)return {ids:[],gap:{code:'BATCH_VERIFICATION_CASES_MISSING',cases:[]}};
    if(ids.length>16)return {ids:[],gap:{code:'BATCH_VERIFICATION_CASES_INVALID',cases:[]}};
    const unknown=ids.filter(id=>!catalogue.has(id)||catalogue.get(id)?.kind==='baseline');
    const human=ids.filter(id=>catalogue.get(id)?.kind==='manual');
    return {ids:ids.filter(id=>['check','decision'].includes(catalogue.get(id)?.kind??'')),
        gap:unknown.length?{code:'BATCH_VERIFICATION_CASES_UNAVAILABLE',cases:[...unknown,...human]}
            :human.length?{code:'BATCH_VERIFICATION_MANUAL_CASES',cases:human}:undefined};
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

function assessCheck(check:Check,{ids,gap}:Plan,baseline:string[],catalogue:Map<string,Case>,receipts:Map<string,RuntimeVerificationResult>):RuntimeVerificationResult {
    const base=baseline.map(id=>receipts.get(id)),results=ids.map(id=>receipts.get(id));
    const evidence=['check='+check.id,...gap?.cases??[],...baseline,...ids].map(id=>{
        if(!baseline.includes(id)&&!ids.includes(id))return id;
        const receipt=receipts.get(id);
        return receipt?id+' ['+receipt.outcome+']: '+receipt.evidence.slice(0,180):id+' [missing]';
    }).join('\n').slice(0,4000);
    const cases=buildCaseReceipts(baseline,ids,gap,catalogue,receipts);
    if([...base,...results].some(row=>row?.code&&['BATCH_VERIFICATION_PERMISSION_DENIED','EACCES','EPERM','FORBIDDEN'].includes(row.code)))
        return manual(check,'BATCH_VERIFICATION_PERMISSION_DENIED',evidence,cases);
    if(gap)return manual(check,gap.code,evidence,cases);
    if(base.some(row=>row?.outcome!=='passed'))
        return {id:check.id,outcome:'retry',code:'BATCH_VERIFICATION_BASELINE_INCOMPLETE',evidence,cases};
    if(results.some(row=>row?.code?.startsWith('VERIFICATION_TEST_')&&(row.outcome==='retry'||row.outcome==='manual')))
        return {id:check.id,outcome:'retry',code:'BATCH_VERIFICATION_TEST_ENVIRONMENT',evidence,cases};
    if(results.some(row=>!row||row.outcome==='retry'))
        return {id:check.id,outcome:'retry',code:'BATCH_VERIFICATION_INCOMPLETE',evidence,cases};
    if(results.some(row=>row?.outcome==='manual'))return manual(check,'BATCH_VERIFICATION_MANUAL_CASES',evidence,cases);
    const failed=results.filter(row=>row?.outcome==='failed');
    if(!failed.length)return {id:check.id,outcome:'passed',evidence,cases};
    if(failed.length>1)return manual(check,'BATCH_VERIFICATION_MULTIPLE_FAILURES',evidence,cases);
    if(!failed[0]?.finding)return manual(check,'BATCH_VERIFICATION_UNATTRIBUTED_FAILURE',evidence,cases);
    const finding=sha256HexSync(JSON.stringify([failed[0].id,failed[0].finding]));
    return {id:check.id,outcome:'failed',evidence,finding,cases};
}

function buildCaseReceipts(baseline:string[],ids:string[],gap:Plan['gap'],catalogue:Map<string,Case>,
    receipts:Map<string,RuntimeVerificationResult>):RuntimeVerificationCaseReceipt[] {
    const rows:RuntimeVerificationCaseReceipt[]=[];
    const toReceipt=(id:string,kind:'baseline'|'check'):RuntimeVerificationCaseReceipt=>{
        const receipt=receipts.get(id);
        return {id,kind,outcome:receipt?.outcome??'missing',...(receipt?.code?{code:receipt.code}:{}),
            ...(receipt?.evidence?{evidence:receipt.evidence.slice(0,400)}:{})};
    };
    for(const id of baseline)rows.push(toReceipt(id,'baseline'));
    for(const id of ids)rows.push(toReceipt(id,'check'));
    for(const id of gap?.cases??[]){
        const isManual=catalogue.get(id)?.kind==='manual';
        rows.push({id,kind:isManual?'manual':'check',outcome:isManual?'manual':'missing',code:gap!.code});
    }
    return rows;
}

function invalid(code:string):Error{return Object.assign(new Error(code),{code});}
