import {it,expect,vi} from 'vitest';
import {execFileSync} from 'node:child_process';
import {mkdir,mkdtemp,rm,writeFile,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {sessionRelease} from '../src/runtime/session-release';

const project={serverId:'server',serverProjectId:'project',principalId:'admin',alias:'prj',root:'/x'};
async function fixture(cleanup:(fn:()=>Promise<void>)=>void) {
    const dir=await mkdtemp(path.join(tmpdir(),'release-test-'));
    cleanup(()=>rm(dir,{recursive:true,force:true}));
    const root=path.join(dir,'source'),log=path.join(dir,'log');
    await mkdir(path.join(root,'scripts'),{recursive:true});
    const script=(name:string,body:string)=>writeFile(path.join(root,'scripts',name+'.sh'),'echo "'+name+' $*" >> ../log\n'+body);
    await script('build',`echo '{"operation":"httpd.build","result":"success","version":"v2","evidence":{"sha256":"${'a'.repeat(64)}"}}'`);
    await script('verify',`echo '{"operation":"httpd.verify","result":"success","version":"v2"}'`);
    await script('deploy','test "$NESTOS_HTTPD_ENQUEUE_ONLY" = 1 && test "$NESTOS_HTTPD_SERVICE_ID" = web');
    const git=(...args:string[])=>execFileSync('git',args,{cwd:root});
    git('init','-q');git('add','.');git('-c','user.name=test','-c','user.email=test@example.org','commit','-qm','test');
    const control={describe:async()=>({id:'web',version:'v1'}),verifyArtifact:vi.fn(),submit:vi.fn(),
        inspect:vi.fn().mockResolvedValue({state:'running'})};
    const open=()=>sessionRelease(control,async()=>root,path.join(dir,'records'));
    const run=(check=async()=>{})=>open().deploy(project,'session','op',new AbortController().signal,check);
    return {root,open,control,run,history:()=>readFile(log,'utf8')};
}

it('runs fixed scripts, deduplicates a submitted switch and checks its receipt on restart',async({onTestFinished})=>{
    const f=await fixture(onTestFinished);
    expect(await f.run()).toMatchObject({state:'running',targetVersion:'v2'});
    f.control.inspect.mockResolvedValue({state:'succeeded'});
    expect(await f.open().status(project,'session')).toMatchObject({state:'succeeded',operationId:'op'});
    expect(await f.open().status(project,'other')).toEqual({state:'missing'});
    await f.run();
    expect(await f.history()).toBe('build \nverify v2\ndeploy v2 op v1\n');
    expect(f.control.verifyArtifact).toHaveBeenCalledOnce();
});
it('stops before switch if permission is revoked or verification fails',async({onTestFinished})=>{
    const f=await fixture(onTestFinished);
    await expect(f.run(async()=>{throw new Error('REVOKED');})).rejects.toThrow('REVOKED');
    f.control.verifyArtifact.mockRejectedValue(new Error('INVALID'));
    await expect(f.run()).rejects.toThrow('INVALID');
    expect(await f.history()).not.toContain('deploy');
    await writeFile(path.join(f.root,'dirty'),'x');
    await expect(f.run()).rejects.toThrow('RELEASE_SOURCE_DIRTY');
});
