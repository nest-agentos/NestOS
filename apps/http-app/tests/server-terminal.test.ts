import {afterEach, describe, expect, it, vi} from 'vitest';
import {NodeServerTerminals} from '../../node-host/src/terminal/server-terminals';
import {TerminalOutputBuffer} from '../../node-host/src/terminal/output-buffer';
import {TerminalOutputNotifier} from '../../node-host/src/terminal/output-notifier';
import {tmuxWindows} from '../../node-host/src/terminal/tmux-windows';
import type {ServerTerminal} from '@nestos/app-contracts/services';
import {RpcPeer, installViewProjections} from '@nestos/app-transport/application';
import {createApplicationRuntime} from '@nestos/app-core';
import {MemoryBackend} from '@nestos/vfs-core';
import {createHostedView} from '@nestos/node-host/http';

const hosts: NodeServerTerminals[] = [];
afterEach(async () => {await Promise.all(hosts.splice(0).map(host => host.dispose()));});
function host() {const value = new NodeServerTerminals(); hosts.push(value); return value;}
it('executes each tmux history RPC with one command targeted at the attached session', async () => {
    const run = async (args: string[]) => {
        commands.push(args);
        return '';
    };
    const commands: string[][] = [];
    let server!: RpcPeer;
    const client = new RpcPeer('client', call => server.handle(call), () => {}, installViewProjections);
    server = new RpcPeer('server', call => client.handle(call), () => {});
    try {
        const boot = await server.bootstrap(tmuxWindows('$4', run)); client.applyUpdates(boot.updates);
        const remote = client.decode(boot.value!) as ReturnType<typeof tmuxWindows>;
        await expect(remote.scrollHistory!(100)).rejects.toMatchObject({code: 'EINVAL'});
        expect(commands).toEqual([]);
        await remote.scrollHistory!(-4);
        await remote.scrollHistory!(2);
        await remote.scrollHistory!(0);
        const condition = ['if-shell', '-F', '-t', '$4:'];
        const inCopyMode = '#{==:#{pane_mode},copy-mode}';
        expect(commands).toEqual([
            [...condition, '#{&&:#{==:#{pane_mode},},#{>:#{history_size},0}}', "copy-mode -e -t '$4:'", ';',
                ...condition, inCopyMode, "send-keys -t '$4:' -X -N 4 scroll-up"],
            [...condition, inCopyMode, "send-keys -t '$4:' -X -N 2 scroll-down"],
            [...condition, inCopyMode, "send-keys -t '$4:' -X cancel"],
        ]);
    } finally {await client.close(); await server.close();}
});

it('captures bounded tmux output from the active pane through the read port', async () => {
    const requests: Array<{args: string[]; maxBytes?: number}> = [];
    const output = 'private-pane-output\nnext line\n';
    const tmux = tmuxWindows('$4', async (args, maxBytes) => {
        requests.push({args, maxBytes});
        return args[0] === 'display-message' ? '%9|3500|40|80|24|0' : output;
    });
    let server!: RpcPeer;
    const client = new RpcPeer('client', call => server.handle(call), () => {}, installViewProjections);
    server = new RpcPeer('server', call => client.handle(call), () => {});
    try {
        const boot = await server.bootstrap(tmux); client.applyUpdates(boot.updates);
        const remote = client.decode(boot.value!) as typeof tmux;
        await expect(remote.capturePane!()).resolves.toEqual({text: output, top: 2960, truncated: true});
        expect(requests[0]?.args.slice(0, 4)).toEqual(['display-message', '-p', '-t', '$4:']);
        expect(requests[1]).toEqual({args: ['capture-pane', '-p', '-t', '%9', '-S', '-3000'], maxBytes: 4 * 1024 * 1024});
        await expect(remote.capturePane!(600)).resolves.toEqual({text: output, top: 560, truncated: true});
        expect(requests[3]?.args).toEqual(['capture-pane', '-p', '-t', '%9', '-S', '-600']);
        await expect(remote.capturePane!(3001)).rejects.toMatchObject({code: 'EINVAL'});
        expect(requests).toHaveLength(4);
    } finally {await client.close(); await server.close();}
});

it('reads older tmux history without gaps after append and eviction', async () => {
    let history = Array.from({length: 1900}, (_, index) => 'row-' + (index + 1));
    let width = 80;
    const tmux = tmuxWindows('$4', async (args, maxBytes) => {
        const state = `%9|${history.length}||${width}|24|0\n`;
        if (!args.includes(';')) return state;
        expect(maxBytes).toBe(4 * 1024 * 1024);
        const grid = [...history, 'live'];
        const start = history.length + Number(args[args.indexOf('-S') + 1]);
        const end = args.includes('-E') ? history.length + Number(args[args.indexOf('-E') + 1]) + 1 : grid.length;
        return state + grid.slice(Math.max(0, start), end).join('\n') + '\n';
    });
    const recent = await tmux.readPaneHistory!();
    expect(recent.text).toBe(history.slice(-600).join('\n') + '\nlive\n');
    expect(recent.top).toBe(600);
    history.push(...Array.from({length: 20}, (_, index) => 'appended-' + index));
    const older = await tmux.readPaneHistory!(recent.before);
    expect(older.text).toBe(history.slice(700, 1300).join('\n') + '\n');
    history = history.slice(160);
    const oldest = await tmux.readPaneHistory!(older.before);
    expect(oldest.text).toBe(history.slice(0, 540).join('\n') + '\n');
    expect(oldest).toMatchObject({truncated: false, before: undefined});
    await expect(tmux.readPaneHistory!('invalid')).rejects.toMatchObject({code: 'EINVAL'});
    width = 82;
    await expect(tmux.readPaneHistory!(older.before)).rejects.toMatchObject({code: 'ECONFLICT'});
});
async function outputUntil(session: ServerTerminal, pattern: RegExp, cursor = 0) {
    let output = '';
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
        const page = await session.readOutput(cursor); output += page.output; cursor = page.cursor;
        if (pattern.test(output)) return {output, cursor};
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('Expected terminal output did not arrive');
}

describe('server Bash terminal', () => {
    it('keeps Bash state, displays stderr, and interrupts foreground jobs through real RPC', async () => {
        const terminals = host();
        let server!: RpcPeer;
        const client = new RpcPeer('client', call => server.handle(call), () => {}, installViewProjections);
        server = new RpcPeer('server', call => client.handle(call), () => {});
        try {
            const boot = await server.bootstrap(terminals); client.applyUpdates(boot.updates);
            const remote = client.decode(boot.value!) as NodeServerTerminals;
            const session = await remote.openTerminal();
            const wake = vi.fn(), stop = await session.onOutput!(wake);
            await session.sendInput("cd /tmp; export NESTOS_TERMINAL_TEST=state; printf '\\nREADY_MARKER\\n'\r");
            let page = await outputUntil(session, /\r?\nREADY_MARKER\r?\n/);
            await expect.poll(() => wake.mock.calls.length).toBeGreaterThan(0);
            expect(wake).toHaveBeenLastCalledWith(expect.any(Number), false, expect.any(Number), expect.any(String));
            stop();
            await client.whenIdle();
            const seen = wake.mock.calls.length;
            await session.sendInput("printf '\\n%s:%s\\n' \"$PWD\" \"$NESTOS_TERMINAL_TEST\"; printf 'STDERR_MARKER\\n' >&2\r");
            page = await outputUntil(session, /\r?\nSTDERR_MARKER\r?\n/, page.cursor);
            expect(page.output).toContain('/tmp:state');
            await session.resizeTerminal(100, 35);
            await session.sendInput('sleep 60\r');
            await new Promise(resolve => setTimeout(resolve, 100));
            await session.sendInput('\x03');
            await session.sendInput("printf '\\nINTERRUPTED_MARKER\\n'\r");
            await outputUntil(session, /\r?\nINTERRUPTED_MARKER\r?\n/, page.cursor);
            await session.sendInput('exit 7\r');
            await expect.poll(async () => (await session.readOutput(0)).exited).toBe(true);
            expect(wake).toHaveBeenCalledTimes(seen);
            expect((await session.readOutput(0)).exitCode).toBe(7);
            await session.dispose();
        } finally {await client.close(); await server.close();}
    }, 15000);

    it('bounds sessions and output, rejects invalid input, and closes live processes with the view', async () => {
        const terminals = host(), first = await terminals.openTerminal(), second = await terminals.openTerminal();
        await expect(terminals.openTerminal()).rejects.toMatchObject({code: 'EBUSY'});
        await expect(first.readOutput(-1)).rejects.toMatchObject({code: 'EINVAL'});
        await expect(first.resizeTerminal(0, 24)).rejects.toMatchObject({code: 'EINVAL'});
        await expect(first.sendInput('x'.repeat(16385))).rejects.toMatchObject({code: 'EINVAL'});
        await first.sendInput("head -c 400000 /dev/zero | tr '\\0' x; printf '\\nOVERFLOW_DONE\\n'\r");
        await expect.poll(async () => (await first.readOutput(0)).truncated).toBe(true);
        await terminals.dispose();
        await expect(first.sendInput('echo bad\r')).rejects.toMatchObject({code: 'EIO'});
        await expect(second.sendInput('echo bad\r')).rejects.toMatchObject({code: 'EIO'});
        await expect(terminals.openTerminal()).rejects.toMatchObject({code: 'EIO'});
    });
});

it('coalesces sustained tmux redraws without delaying an isolated echo', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'performance']});
    const notifier = new TerminalOutputNotifier('test', true), wake = vi.fn();
    try {
        await notifier.subscribe(wake);
        for (let i = 0; i < 24; i++) {
            notifier.changed(i + 1, false, i, 'x');
            await vi.advanceTimersByTimeAsync(16);
        }
        await vi.advanceTimersByTimeAsync(150);
        expect(wake.mock.calls.length).toBeLessThanOrEqual(13);
        expect(wake.mock.calls.map(call => call[3]).join('')).toBe('x'.repeat(24));
        notifier.changed(25, false, 24, 'y');
        await vi.advanceTimersByTimeAsync(1);
        expect(wake).toHaveBeenLastCalledWith(25, false, 24, 'y');
    } finally {notifier.clear(); vi.useRealTimers();}
});

it('bounds escaped tmux output on the event stream and preserves every retained byte across cursor-only hints', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'performance']});
    const report = vi.spyOn(console, 'info').mockImplementation(() => {});
    const notifier = new TerminalOutputNotifier('test', true), buffer = new TerminalOutputBuffer();
    const redraw = '\x1b[1m界'.repeat(1024);
    let received = '', bytes = 0;
    const wake = vi.fn((_cursor: number, _ended: boolean, start?: number, chunk?: string) => {
        if (chunk !== undefined) bytes += Buffer.byteLength(JSON.stringify(chunk));
        received += chunk !== undefined && start === received.length ? chunk : buffer.read(received.length, 'retained').output;
    });
    try {
        await notifier.subscribe(wake);
        for (let i = 0; i < 60; i++) {
            const offset = buffer.cursor;
            buffer.append(redraw);
            notifier.changed(buffer.cursor, false, offset, redraw);
            await vi.advanceTimersByTimeAsync(64);
        }
        await vi.advanceTimersByTimeAsync(200);
        expect(received).toBe(redraw.repeat(60));
        expect(bytes).toBeLessThanOrEqual((64 + 4 * 32) * 1024);
        expect(wake.mock.calls.some(call => call[2] === undefined && call[3] === undefined)).toBe(true);
        expect(report).toHaveBeenCalledExactlyOnceWith('[TerminalOutput]', expect.objectContaining({code: 'TERMINAL_OUTPUT_CURSOR_ONLY'}));
        expect(JSON.stringify(report.mock.calls)).not.toContain('界');
        expect(wake.mock.calls.length).toBeLessThanOrEqual(36);
        notifier.changed(buffer.cursor + 1, false, buffer.cursor, 'x');
        await vi.advanceTimersByTimeAsync(1);
        expect(wake).toHaveBeenLastCalledWith(buffer.cursor + 1, false, buffer.cursor, 'x');
    } finally {report.mockRestore(); notifier.clear(); vi.useRealTimers();}
});

it('leaves regular terminal echoes inline regardless of the tmux budget', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'performance']});
    const notifier = new TerminalOutputNotifier('test'), wake = vi.fn();
    const chunk = '字'.repeat(8192);
    try {
        await notifier.subscribe(wake);
        for (let i = 0; i < 8; i++) {
            notifier.changed((i + 1) * chunk.length, false, i * chunk.length, chunk);
            await vi.advanceTimersByTimeAsync(16);
        }
        expect(wake).toHaveBeenCalledTimes(8);
        expect(wake.mock.calls.every(call => call[3] === chunk)).toBe(true);
    } finally {notifier.clear(); vi.useRealTimers();}
});

it('identifies only mouse-enabled alternate panes outside copy mode for direct scrolling', async () => {
    const tmux = tmuxWindows('$4', async () => '@1 1 1 110 full screen\n@2 2 0 111 copy\n@3 3 0 010 shell\n@4 4 0 100 editor\n');
    const windows = await tmux.listWindows();
    expect(windows.filter(window => window.applicationWheel)).toEqual([
        {id: '@1', index: 1, active: true, applicationWheel: true, name: 'full screen'},
    ]);
    expect(windows).toHaveLength(4);
});

it('leaves history to the full-screen app and invalidates old tmux cursors', async () => {
    let alternate = 0;
    const firstPage = Array.from({length: 600}, (_, index) => 'retained-' + index).join('\n') + '\n';
    const run = vi.fn(async (args: string[]) => {
        const state = `%9|900||80|24|${alternate}\n`;
        if (!args.includes(';')) return state;
        return state + firstPage;
    });
    const tmux = tmuxWindows('$4', run);
    const first = await tmux.readPaneHistory!();
    expect(first).toMatchObject({text: firstPage, truncated: true, before: expect.any(String)});
    alternate = 1;
    await expect(tmux.readPaneHistory!(first.before)).rejects.toMatchObject({code: 'ECONFLICT'});
    run.mockClear();
    await expect(tmux.readPaneHistory!()).resolves.toEqual({text: '', top: 0, truncated: false, alternateScreen: 'application'});
    expect(run).toHaveBeenCalledTimes(1);
});

it('exposes server terminals only to administrator views and releases them on view closure', async () => {
    const runtime = await createApplicationRuntime({backend: new MemoryBackend(), ownerKind: 'web', startupMode: 'interactive', digitalTwinAutoStart: false});
    const admin = await createHostedView(runtime), user = await createHostedView(runtime, true);
    try {
        expect(user.root.backend.serverTerminals).toBeUndefined();
        const session = await admin.root.backend.serverTerminals!.openTerminal();
        await admin.close();
        await expect(session.sendInput('echo forbidden\r')).rejects.toMatchObject({code: 'EIO'});
    } finally {await admin.close(); await user.close(); await runtime.dispose();}
}, 15000);

it('persists private commands and Bash history without recording interactive input', async () => {
    const {mkdtemp, mkdir, readdir, stat, rm} = await import('node:fs/promises');
    const path = await import('node:path');
    const base = path.resolve('../../_nestos/kanban/artifacts/terminal-tests'); await mkdir(base, {recursive:true});
    const directory = await mkdtemp(path.join(base, 'case-'));
    const first = new NodeServerTerminals(directory), second = new NodeServerTerminals(directory);
    try {
        await Promise.all([first.saveCommand({id:'one',name:'One',command:'printf one'}),second.saveCommand({id:'two',name:'Two',command:'printf two'})]);
        expect((await first.listCommands()).map(row=>row.id).sort()).toEqual(['one','two']);
        await first.saveCommand({id:'one',name:'Edited',command:'printf edited'}); await second.deleteCommand('two');
        expect(await second.listCommands()).toEqual([{id:'one',name:'Edited',command:'printf edited'}]);
        await expect(first.saveCommand({id:'bad!',name:'Bad',command:'x'})).rejects.toMatchObject({code:'EINVAL'});
        await expect(first.saveCommand({id:'oversize',name:'Bad',command:'汉'.repeat(6000)})).rejects.toMatchObject({code:'EINVAL'});
        await expect(first.saveCommand({name:'Bad',command:'x'} as any)).rejects.toMatchObject({code:'EINVAL'});
        const {getLogger}=await import('@nestos/common');
        const logs=JSON.stringify(getLogger().query({modules:['server-terminal']}));
        expect(logs).not.toContain('printf edited');expect(logs).not.toContain('private-password-value');
        expect(logs).toContain('EINVAL');
        const session=await first.openTerminal();
        let page=await outputUntil(session,/\x1b\[\?2004h.*[$#] /);
        await session.sendInput('false\r'); page=await outputUntil(session,/[$#] /,page.cursor);
        await session.sendInput("printf 'STATUS:%s\\n' \"$?\"\r"); page=await outputUntil(session,/STATUS:1\r?\n/,page.cursor);
        await session.sendInput("for x in marker; do\rprintf 'MULTI_%s\\n' \"$x\"\rdone\r"); page=await outputUntil(session,/MULTI_marker\r?\n/,page.cursor);
        await session.sendInput("printf 'HISTORY_READY\\n'\r"); page=await outputUntil(session,/HISTORY_READY\r?\n/,page.cursor);
        await session.sendInput("read -rs REPLY; printf 'INPUT_DONE\\n'\r");
        await new Promise(resolve=>setTimeout(resolve,100)); await session.sendInput('private-password-value\r');
        await outputUntil(session,/INPUT_DONE\r?\n/,page.cursor);
        await expect.poll(async()=> (await second.listHistory()).some(row=>row.includes('INPUT_DONE'))).toBe(true);
        const history=await second.listHistory();expect(history.some(row=>row.includes('HISTORY_READY'))).toBe(true);
        expect(history.some(row=>row.includes('MULTI_%s')&&row.includes('\n'))).toBe(true);
        expect(history.join('\n')).not.toContain('private-password-value');
        expect(JSON.stringify(getLogger().query({modules:['server-terminal']}))).not.toContain('private-password-value');
        await session.dispose(); await first.dispose(); await second.dispose();
        const {execFile}=await import('node:child_process');const {promisify}=await import('node:util');
        const script="import {NodeServerTerminals} from '../node-host/src/terminal/server-terminals.ts'; const host=new NodeServerTerminals(process.argv[1]); const commands=await host.listCommands(), history=await host.listHistory(); console.log(JSON.stringify({commands:commands.length,history:history.some(row=>row.includes('HISTORY_READY'))})); await host.dispose();";
        const restarted=await promisify(execFile)(process.execPath,['--import','tsx','--input-type=module','-e',script,directory],{timeout:15000});
        expect(JSON.parse(restarted.stdout.trim())).toEqual({commands:1,history:true});
        const reopened=new NodeServerTerminals(directory);
        try {
            expect(await reopened.listCommands()).toHaveLength(1);expect(await reopened.listHistory()).toEqual(history);
            const again=await reopened.openTerminal(), start=await outputUntil(again,/[$#] /);
            await again.sendInput("printf 'RESTART_NEW\\n'\r");await outputUntil(again,/RESTART_NEW\r?\n/,start.cursor);
            await expect.poll(async()=> (await reopened.listHistory())[0]?.includes('RESTART_NEW')).toBe(true);
            expect((await reopened.listHistory()).filter(row=>row.includes('HISTORY_READY'))).toHaveLength(1);
            await again.sendInput('exit 7\r');await expect.poll(async()=> (await again.readOutput(0)).exited).toBe(true);
            expect((await again.readOutput(0)).exitCode).toBe(7);
        } finally {await reopened.dispose();}
        expect((await stat(directory)).mode & 0o777).toBe(0o700);
        for (const name of await readdir(directory)) expect((await stat(path.join(directory,name))).mode & 0o077).toBe(0);
    } finally {await first.dispose();await second.dispose();await rm(directory,{recursive:true,force:true});}
}, 20000);

it('merges consecutive history and preserves commands across concurrent terminals', async () => {
    const {mkdtemp,mkdir,readFile,rm} = await import('node:fs/promises'); const path = await import('node:path');
    const base=path.resolve('../../_nestos/kanban/artifacts/terminal-tests');await mkdir(base,{recursive:true});
    const directory=await mkdtemp(path.join(base,'concurrent-'));
    const first=new NodeServerTerminals(directory), second=new NodeServerTerminals(directory);
    try {
        const a=await first.openTerminal(),b=await second.openTerminal();
        const [startA,startB]=await Promise.all([outputUntil(a,/[$#] /),outputUntil(b,/[$#] /)]);
        await a.sendInput("printf 'A_FIRST\\n'\r"); await outputUntil(a,/A_FIRST\r?\n/,startA.cursor);
        await expect.poll(async()=> (await first.listHistory()).some(row=>row.includes('A_FIRST'))).toBe(true);
        await b.sendInput("printf 'B_MIDDLE\\n'\r"); await outputUntil(b,/B_MIDDLE\r?\n/,startB.cursor);
        await expect.poll(async()=> (await first.listHistory())[0]?.includes('B_MIDDLE')).toBe(true);
        await a.sendInput("printf 'A_FIRST\\n'\r");
        await expect.poll(async()=> (await first.listHistory()).filter(row=>row.includes('A_FIRST')).length).toBe(2);
        await a.sendInput("printf 'A_FIRST\\n'\r");
        await expect.poll(async()=> ((await readFile(path.join(directory,'history'),'utf8')).match(/A_FIRST/g)??[]).length).toBe(3);
        const rows=await first.listHistory();expect(rows.filter(row=>row.includes('A_FIRST'))).toHaveLength(2);
        for(let i=0;i<35;i++) await b.sendInput(`printf 'LIMIT_${String(i).padStart(2,'0')}\\n'\r`);
        await expect.poll(async()=> (await second.listHistory())[0]?.includes('LIMIT_34'),{timeout:10000}).toBe(true);
        const latest=await second.listHistory();expect(latest).toHaveLength(30);expect(latest.at(-1)).toContain('LIMIT_05');
        await first.dispose();await second.dispose();
    } finally {await first.dispose();await second.dispose();await rm(directory,{recursive:true,force:true});}
},30000);

it('rejects a symlink in private terminal storage without exposing its target', async () => {
    const {mkdtemp,mkdir,symlink,rm}=await import('node:fs/promises');const path=await import('node:path');
    const base=path.resolve('../../_nestos/kanban/artifacts/terminal-tests');await mkdir(base,{recursive:true});
    const directory=await mkdtemp(path.join(base,'invalid-')),host=new NodeServerTerminals(directory);
    try {
        await symlink('/etc/passwd',path.join(directory,'commands.json'));
        await expect(host.listCommands()).rejects.toMatchObject({code:'EIO'});
    } finally {await host.dispose();await rm(directory,{recursive:true,force:true});}
});

it('keeps exact cursor ranges across page boundaries, overflow and oversized writes', async () => {
    const {TerminalOutputBuffer} = await import('../../node-host/src/terminal/output-buffer');
    const buffer = new TerminalOutputBuffer();
    let text = '';
    for (const size of [0, 1, 32767, 4, 260001, 65536, 300003, 23, 32768]) {
        const chunk = 'abc中文!'.repeat(Math.ceil(size / 6)).slice(0, size);
        buffer.append(chunk);
        text += chunk;
        expect(buffer.cursor).toBe(text.length);
        const oldest = Math.max(0, text.length - 262144);
        for (const cursor of [0, oldest, Math.max(0, text.length - 32769), text.length]) {
            const start = Math.max(cursor, oldest);
            const output = text.slice(start, start + 32768);
            expect(buffer.read(cursor, 'retained')).toEqual({output: text.slice(start), cursor: text.length, truncated: cursor < oldest});
            expect(buffer.read(cursor)).toEqual({output, cursor: start + output.length, truncated: cursor < oldest});
        }
    }
    expect(() => buffer.read(buffer.cursor + 1)).toThrow();
});
