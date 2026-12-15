import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {captureBuildRevision} from '../build-source-revision.mjs';
import {withBuildCheckout} from '../build-checkout.mjs';
import {buildTagName, canRebuild, readBuildTag, recordBuildTag, workspaceVersion} from '../build-tags.mjs';

function git(cwd,...args) {
    return execFileSync('git',['-c','core.hooksPath=/dev/null','-c','commit.gpgSign=false',
        '-c','user.name=Fixture','-c','user.email=test@localhost',...args],{cwd,encoding:'utf8',stdio:'pipe'}).trim();
}
function repo(t) {
    const root = mkdtempSync(path.join(tmpdir(),'nestos-build-tags-'));
    t.after(() => rmSync(root,{recursive:true,force:true}));
    git(root,'init','-q');
    writeFileSync(path.join(root,'package.json'),'{"version":"0.5.3"}');
    git(root,'add','.');
    git(root,'commit','-qm','fixture');
    return root;
}

test('repeat builds reuse an immutable tag while a different source fails closed', t => {
    const root = repo(t), revision = captureBuildRevision(root);
    const version = '0.5.3~rc1+2', tag = recordBuildTag(root,revision,'deb-cells',version,{sha256:'abc'});
    assert.equal(tag,'build/deb-cells/0.5.3%7Erc1+2');
    const oid = git(root,'rev-parse',tag);
    assert.equal(recordBuildTag(root,revision,'deb-cells',version),tag);
    assert.equal(git(root,'rev-parse',tag),oid);
    assert(canRebuild(root,'deb-cells',version,'abc'));
    assert(!canRebuild(root,'deb-cells',version,'modified'));
    writeFileSync(path.join(root,'example.ts'),'export const v = 2;');
    const next = captureBuildRevision(root);
    assert.throws(() => recordBuildTag(root,next,'deb-cells',version),{code:'BUILD_TAG_CONFLICT'});
    assert.equal(git(root,'rev-parse',tag),oid);
    assert.throws(() => recordBuildTag(root,revision,'workspace','1'),{code:'BUILD_SOURCE_CHANGED'});
    assert.equal(git(root,'tag','-l','build/workspace/*'),'');
});

test('a dirty tagged snapshot retains submodule edits without changing either HEAD or the index',async t => {
    const root = repo(t), child = repo(t), module = path.join(root,'lib');
    git(root,'-c','protocol.file.allow=always','submodule','add','-q',child,'lib');
    git(root,'commit','-qm','add library');
    writeFileSync(path.join(module,'example.ts'),'export const v = 3;');
    const original = git(root,'rev-parse','HEAD'), before = git(module,'rev-parse','HEAD');
    const initial = git(root,'write-tree'), revision = captureBuildRevision(root);
    const version = workspaceVersion(root,revision), tag = recordBuildTag(root,revision,'workspace',version);
    const info = readBuildTag(root,tag);
    assert.equal(info.commit,revision.commit);
    assert.equal(readBuildTag(module,tag).commit,revision.links[0].commit);
    assert(canRebuild(root,'workspace',version));
    await withBuildCheckout(root,info.commit,async directory => {
        assert.equal(readFileSync(path.join(directory,'lib/example.ts'),'utf8'),'export const v = 3;');
    });
    assert.equal(git(root,'rev-parse','HEAD'),original);
    assert.equal(git(module,'rev-parse','HEAD'),before);
    assert.equal(git(root,'write-tree'),initial);
    rmSync(path.join(root,'.git/modules/lib'),{recursive:true});
    assert(!canRebuild(root,'workspace',version));
});

test('foreign tags, aliases, ref expressions and unsupported target names cannot trigger a rebuild', t => {
    const root = repo(t);
    git(root,'tag','build/deb-cells/1');
    assert(!canRebuild(root,'deb-cells','1'));
    assert.throws(() => readBuildTag(root,'build/deb-cells/1'),{code:'BUILD_TAG_CONFLICT'});
    assert.throws(() => readBuildTag(root,'build/deb-cells/1^{}'),{code:'BUILD_TAG_INVALID'});
    assert.throws(() => buildTagName('push','1'),{code:'BUILD_TAG_INVALID'});
    assert.throws(() => buildTagName('workspace','../../work'),{code:'BUILD_TAG_INVALID'});
    assert.throws(() => readBuildTag(root,'build/workspace/2'),{code:'BUILD_TAG_MISSING'});
});
