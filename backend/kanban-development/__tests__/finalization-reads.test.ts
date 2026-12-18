import {expect,it,vi} from 'vitest';
import {finalizationReads} from '../src/finalization-reads';

it('combines read-only keys, preserves input order and isolates a failed target',async()=>{
    const getMany=vi.fn(async(keys:string[])=>{
        if(keys.includes('bad'))throw Error('bad');
        return keys;
    });
    const reader=finalizationReads({getMany} as never);
    expect(await Promise.all([reader.get('a'),reader.getMany(['b','a'])])).toEqual(['a',['b','a']]);
    expect(getMany).toHaveBeenCalledOnce();
    expect(await Promise.allSettled([reader.get('bad'),reader.get('b')])).toMatchObject([
        {status:'rejected'},{status:'fulfilled',value:'b'}
    ]);
});
