import {it,expect} from 'vitest';
import {createVFS,MemoryBackend} from '@nestos/vfs-core';
import {profileSeqReads,seqTiming} from '../src/logging/seq-profile';

it('isolates concurrent SeqFile profiles and never emits dynamic keys or values',async()=>{
    const {manager}=await createVFS({rootBackend:new MemoryBackend()});
    try{
        const fs=await manager.openFileSystem('/'),seq=fs.meta.seq!;
        const path='/private.seq';
        await fs.driver.createFile({parentPath:'/',name:'private.seq',type:'seqfile'});
        await seq.setEntry(path,'secret','秘密');
        const [a,b]=await Promise.all([
            profileSeqReads(async()=>{await seq.getEntries(path,['secret','absent']);return seqTiming();}),
            profileSeqReads(async()=>{await seq.readTransaction!(tx=>tx.getEntry(path,'secret'),path);return seqTiming();})
        ]);
        expect(a).toContain('reads=1 keys=2 bytes=6 failures=0');
        expect(b).toContain('reads=1 keys=1 bytes=6 failures=0');
        expect(String(a)+b).not.toMatch(/secret|private|秘密/);
        expect(seqTiming()).toBeUndefined();
    }finally{await manager.dispose();}
});
