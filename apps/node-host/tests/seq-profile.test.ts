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

it('counts actual executions of a reused SQLite statement inside the current request',async()=>{
    const {instrumentSql}=await import('../src/storage/profile-sql');
    const db=instrumentSql({prepare:()=>({get:()=>1,all:()=>[],run:()=>1}),exec:()=>{},close:()=>{}});
    const query=db.prepare('SELECT secret FROM private');
    query.get();
    const timed=profileSeqReads(()=>{
        db.exec('BEGIN');
        query.get();
        query.all();
        db.exec('COMMIT');
        return seqTiming();
    });
    expect(timed).toContain('reads=2 metadata=0 control=2 writes=0');
    expect(timed).not.toMatch(/secret|private/);
});

it('bounds the ordered point trace and exposes only fixed families, counts and sizes',async()=>{
    const {recordBatch}=await import('../src/storage/record-flow');
    const point={path:'/var/lib/kanban/automation.seq',field:'__vfs_seq__:management-current/1/private'};
    const header=profileSeqReads(()=>{
        for(let i=0;i<82;i++)recordBatch([point],['秘密']);
        return seqTiming();
    });
    expect(header).toContain('/current/1/6');
    expect(header).toContain('skipped=2');
    expect(header).not.toMatch(/private|秘密|automation.seq/);
});
