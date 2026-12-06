import {cleanupReviewInstruction} from '@nestos/kanban-development';
import {expect,it} from 'vitest';
import {kanbanConfigurationDefaults} from '../src/resources/catalog';
import {promptReferenceSections} from '../src/run/prompt-reference-sections';
import {decisionPromptContext} from '../src/kanban/decision-creation-methods';
import {hasMarkdownSection} from '../src/run/prompt-bundle';
import {channelInstruction} from '../src/presets/kanban-development';
import {maintenanceInstruction} from '../src/presets/kanban-maintenance';
const files=Object.entries(kanbanConfigurationDefaults).map(([name,content])=>({name,content,sha256:'frozen',source:'fixture'}));
it('discloses a short decision entry while retaining its protocol for a later scoped read',()=>{
 const sections=promptReferenceSections(files,'decision-propose.md');
 expect(Buffer.byteLength(sections['decision-propose.md'])).toBeLessThan(800);
 expect(sections['decision-propose.md']).not.toContain('decision.apply-edit');
 expect(sections['decision-actions.md']).toContain('decision.apply-edit');
 expect(sections['session-protocol.md']).toContain('replyTo');
 expect(Object.keys(sections).sort()).toEqual(['decision-actions.md','decision-propose.md','session-protocol.md']);
 expect(sections).not.toHaveProperty('task.md');expect(sections).not.toHaveProperty('operation.md');
});
it('keeps proposal and approval schemas off the first read while supporting earlier customized entries',()=>{
 const current=decisionPromptContext('确认决策',kanbanConfigurationDefaults['decision-propose.md']);
 expect(current.commands).not.toHaveProperty('methods');
 expect(current.sections['decision-preview']).toMatchObject({method:'propose'});
 expect(current.sections['decision-preview'].next).toContain('schedule or manual start');
 expect(current.sections['decision-preview'].next).toContain('returned modules');
 expect(current.sections['decision-confirm']).toMatchObject({method:'confirm',recovery:{method:'status'}});
 const legacy=decisionPromptContext('确认旧提案','Use context.decisionCommands to propose');
 expect(legacy.commands).toMatchObject({confirmText:'确认旧提案',methods:{propose:{},confirm:{},status:{}}});
 expect(legacy.sections).toEqual(current.sections);
 const partial=decisionPromptContext('确认决策','Use `decision-preview` and recover using context.decisionCommands');
 expect(partial.commands).toHaveProperty('methods');
 expect(partial.sections['decision-preview']).toMatchObject({method:'propose'});
});
it('keeps custom Markdown references bounded and immutable even with cycles',()=>{
 const custom=[{name:'entry.md',content:'Read `guide.md` and README.md.'},{name:'guide.md',content:'Read `entry.md` when needed.'},{name:'unused.md',content:'Unrelated private task'}].map(file=>({...file,source:'project',sha256:'frozen'}));
 const before=JSON.stringify(custom),sections=promptReferenceSections(custom,'entry.md');
 expect(Object.keys(sections).sort()).toEqual(['entry.md','guide.md']);expect(sections['guide.md']).toBe(custom[1].content);expect(JSON.stringify(custom)).toBe(before);
});
it('loads the task entry before workspace and delivery manuals and preserves host terminal hooks',()=>{
 const bootstrap=channelInstruction({commit:'changes',prompts:{files}} as never,'task.md',[]);
 expect(bootstrap).toContain('identity, instructions, task.md');expect(bootstrap).not.toContain('identity, policy');
 expect(bootstrap).not.toContain('policy.gitIdentity');expect(bootstrap.length).toBeLessThan(400);
 expect(kanbanConfigurationDefaults['task.md']).toContain('workspace-rules.md');
 expect(kanbanConfigurationDefaults['workspace-rules.md']).toContain('Limit search and debug output');
 expect(kanbanConfigurationDefaults['delivery.md']).toContain('preserve the command exit status');
 expect(kanbanConfigurationDefaults['delivery.md']).toContain('complete log in the authorized evidence scope');
 for(const stage of ['postload.failed','postload.cancelled','cleanup'])expect(hasMarkdownSection(kanbanConfigurationDefaults['task.md'],stage)).toBe(true);
});
it.each(['analyze','build','deploy','merge'] as const)('starts %s with one Markdown entry and defers result instructions',action=>{
 const text=maintenanceInstruction(action);expect(Buffer.byteLength(text)).toBeLessThan(100);
 expect(text).toContain('-pre.md');expect(text).not.toContain('-post.md');expect(text).not.toContain('operation-result.md');expect(text.startsWith('{')).toBe(false);
});
it.each(['task.md', 'task-merge-post.md', 'operation-result.md'])('makes the concise learning contract reachable from %s', entry => {
 const sections = promptReferenceSections(files, entry);
 expect(sections['session-learnings.md']).toContain('payload.learnings');
 expect(sections['session-learnings.md']).toContain('formally associated Task IDs');
 expect(sections['session-learnings.md'].split(/\s+/).length).toBeLessThan(90);
});

it('keeps automatic local commit guidance concise and separate from integration authority',()=>{
 const task=kanbanConfigurationDefaults['task.md'],rules=kanbanConfigurationDefaults['workspace-rules.md'],delivery=kanbanConfigurationDefaults['delivery.md'];
 expect(task.length).toBeLessThan(900);expect(rules.length).toBeLessThan(1600);expect(task.length+rules.length+delivery.length).toBeLessThan(4000);
 expect(delivery).toContain('automatically commits task-owned changes');expect(delivery).toContain('no repeat confirmation');
 expect(delivery).toContain('`changes` explicitly leaves edits uncommitted');expect(delivery).toContain('children before parent gitlinks');
 expect(delivery).toContain('policy.gitIdentity');expect(delivery).toContain('commit-trailers.txt');
 expect(delivery).toContain('does not authorize merge, push');expect(delivery).toContain('without edits, commits');
 expect(rules).not.toContain('commit-trailers.txt');
 expect(delivery).toContain('read and follow `task-source-sync.md` before final delivery');
 expect(promptReferenceSections(files,'task.md')['task-source-sync.md']).toContain('Never pull into, checkout or mutate the shared target');
});

it('defaults to no optional verification and keeps conflict guidance short and discoverable',()=>{
 expect(kanbanConfigurationDefaults['decision-propose.md']).toContain('without optional verification');
 expect(kanbanConfigurationDefaults['decision-actions.md']).toContain('Do not ask about verification unless requested');
 expect(kanbanConfigurationDefaults['task-merge-pre.md']).toContain('kanban.context.resolve');
 expect(kanbanConfigurationDefaults['task-merge-pre.md'].length).toBeLessThan(900);
 expect(kanbanConfigurationDefaults['task-integrate-pre.md']).toContain('Leave both checkouts, refs and indexes untouched');
 expect(kanbanConfigurationDefaults['task-integrate-pre.md'].length).toBeLessThan(1000);
});

it('assigns source handoff to execution and final software delivery to coordination',()=>{
 const {planning,task,delivery,coordination,actions}={
  planning:kanbanConfigurationDefaults['planning.md'],task:kanbanConfigurationDefaults['task.md'],
  delivery:kanbanConfigurationDefaults['delivery.md'],coordination:kanbanConfigurationDefaults['task-coordinate-pre.md'],
  actions:kanbanConfigurationDefaults['coordination-actions.md'],
 };
 expect(planning).toContain('子任务的 acceptance 只描述源代码交接标准');
 expect(task).toContain('The coordination task owns final integration, build, deployment and acceptance');
 expect(delivery).toContain('The coordination task owns end-to-end acceptance');
 expect(coordination).toContain('Disabled deployment and acceptance steps stay disabled');
 expect(actions).toContain('On the top-level management task');
 expect(actions).toContain('`delivery.read`');
 expect(actions).toContain('`delivery.run`');
});

it('makes report packaging guidance available during delivery and keeps recovery on the existing result', () => {
    const delivery = promptReferenceSections(files, 'task.md');
    const recovery = promptReferenceSections(files, 'task-recovery-pre.md');
    const packaging = delivery['report-packaging.md'];
    expect(packaging).toContain('_nestos/kanban/artifacts');
    expect(packaging).toContain('_nestos/kanban/retained-environment');
    expect(packaging).toContain('hash-matched copy');
    expect(packaging).toContain('2,000 files and 256 MiB');
    expect(recovery['report-packaging.md']).toBe(packaging);
    expect(recovery['task-recovery-pre.md']).toContain('evidence, hashes, and existing result');
    expect(recovery['task-recovery-pre.md']).toContain('formal handoff receipt');
});

it('keeps automatic reanalysis instructions short without asking to confirm routine version drift',()=>{
 expect(kanbanConfigurationDefaults['task-merge-pre.md']).toContain('refreshes stale analysis automatically');
 expect(kanbanConfigurationDefaults['task-merge-pre.md']).toContain('List every actual conflict even if the resolution is clear');
 expect(kanbanConfigurationDefaults['task-integrate-pre.md']).toContain('Report version drift for host reanalysis');
 expect(kanbanConfigurationDefaults['task-merge-pre.md']).not.toContain('separate merge confirmation');
});

it('sends the cleanup review ID and retains the old enqueue body for legacy recovery',()=>{
 const context={directory:'private-worktree',resources:['legacy-details'.repeat(512)]};
 const current=cleanupReviewInstruction('review-id'),legacy=cleanupReviewInstruction('review-id',context);
 expect(current).toContain('method:"cleanup.read"');expect(current).toContain('method:"cleanup.complete"');
 expect(current).toContain('review-id');expect(current).not.toContain(context.directory);
 expect(Buffer.byteLength(current)).toBeLessThan(1250);
 expect(legacy).toContain(JSON.stringify(context));
});
