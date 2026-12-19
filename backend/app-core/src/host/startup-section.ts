import type {StartupReadSection} from '@nestos/app-contracts/services';
export async function readSection<T>(operationId:string,stage:string,read:()=>Promise<T>):Promise<StartupReadSection<T>> {
    const started=Date.now();
    try {
        const value=await read();
        console.info('[ApplicationRead]',{operation:'application.startup.read',operationId,stage,result:'success',durationMs:Date.now()-started});
        return {value};
    }catch(error) {
        const raw=(error as {code?:unknown})?.code,code=typeof raw==='string'&&/^[A-Z][A-Z0-9_]{0,79}$/.test(raw)?raw:'STARTUP_READ_FAILED';
        console.warn('[ApplicationRead]',{operation:'application.startup.read',operationId,stage,result:'failure',code,durationMs:Date.now()-started});
        return {code};
    }
}
