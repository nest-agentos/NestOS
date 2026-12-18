import {createModuleLogger, sha256HexSync} from '@nestos/common';
import type {ApplicationBackend} from '@nestos/app-contracts/services';

const documentKey = 'session_board_visits_v1';
const key = (sessionId:string, branch:string) => sha256HexSync(JSON.stringify([sessionId,branch]));
const log = createModuleLogger('board-visits');
type Port = Partial<Pick<ApplicationBackend,'readUiDocuments'|'writeUiDocuments'>>;

/** Shared by the workbench monitor and its retained session panels. */
export class BlackboardVisits {
    private readonly seen = new Map<string,number>();
    private readonly listeners = new Set<() => void>();
    private readonly panels = new Set<() => void>();
    private pending?: {key:string; revision:number; expires:number};
    private loading?: Promise<void>;
    private saving = Promise.resolve();

    constructor(private readonly port: Port) {}

    private load() {
        return this.loading ??= (async () => {
            const saved = (await this.port.readUiDocuments?.([documentKey]))?.[documentKey];
            if (!Array.isArray(saved)) return;
            for (const row of saved.slice(-512)) {
                if (Array.isArray(row) && typeof row[0]==='string' && /^[a-f0-9]{64}$/.test(row[0]) && Number.isSafeInteger(row[1]))
                    this.seen.set(row[0],row[1]);
            }
        })().catch(() => {log.warn('board.visits',{stage:'read',result:'failure',code:'VISITS_READ_FAILED'});});
    }

    async unread(id:string, branch:string, revision:number) {
        await this.load();
        return revision > (this.seen.get(key(id,branch)) ?? 0);
    }

    async viewed(id:string, branch:string, revision:number) {
        await this.load();
        const name = key(id,branch);
        if ((this.seen.get(name) ?? 0) >= revision) return;
        this.seen.delete(name);
        this.seen.set(name,revision);
        if (this.seen.size > 512) this.seen.delete(this.seen.keys().next().value!);
        this.listeners.forEach(listener => listener());
        this.saving = this.saving.then(async () => {
            await this.port.writeUiDocuments?.({[documentKey]:[...this.seen]});
        }).catch(() => {log.warn('board.visits',{stage:'save',result:'failure',code:'VISITS_SAVE_FAILED'});});
        await this.saving;
    }

    observe(listener:()=>void) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    reveal(id:string, branch:string, revision:number) {
        this.pending = {key:key(id,branch),revision,expires:Date.now()+15000};
        this.panels.forEach(show => show());
    }

    bind(id:string, branch:string, show:(revision:number)=>boolean) {
        const name = key(id,branch);
        const check = () => {
            const request = this.pending;
            if (request?.key === name && request.expires > Date.now() && show(request.revision)) this.pending = undefined;
        };
        this.panels.add(check);
        return {check, close:() => this.panels.delete(check)};
    }
}
