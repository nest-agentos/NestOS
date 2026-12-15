import {createModuleLogger, escapeHTML as html, randomUUID, t} from '@nestos/common';
import {formatDateTime} from '@nestos/ui-common';
import {MCP_GRANT_SCOPES, type McpGrantInfo, type McpGrantManagement, type McpGrantScope} from '@nestos/app-contracts/user-permissions';
import type {SuperadminPort, SuperadminResourceSummary} from '@nestos/app-contracts/superadmin';
import './mcp-grants.css';

interface Options {
    sessionId: string;
    branch: string;
    title: string;
    canOperate: boolean;
    mcpGrants: McpGrantManagement;
    port: Pick<SuperadminPort, 'listResources'>;
}
const logger = createModuleLogger('mcp-grants');
const scopeLabel = (scope: McpGrantScope) => html(t(`mcpGrants.${scope}`));
const requiresOperation = (scope: McpGrantScope) => scope.endsWith('.propose') || scope === 'analysis.run';
type Action = 'release' | 'bindProxy' | 'list' | 'issue' | 'revoke' | 'audit';
const invalid = () => Object.assign(new Error('Invalid grant receipt'), {code: 'GRANT_RECEIPT_INVALID'});

export function showMcpGrants(options: Options, signal: AbortSignal) {
    if (signal.aborted) return Promise.resolve();
    return new Promise<void>(resolve => new GrantDialog(options).open(signal, resolve));
}

function markup({title, branch, canOperate}: Options) {
    const choices = MCP_GRANT_SCOPES.filter(scope => canOperate || !requiresOperation(scope));
    return `<header><strong>${html(t('mcpGrants.title'))}</strong>
        <button type="button" data-action="close">${html(t('action.close'))}</button></header>
        <p>${html(title)} · ${html(branch)} · <code>${html(location.origin)}/api/mcp</code></p>
        <p>${html(t('mcpGrants.access'))}</p>
        <form autocomplete="off"><fieldset disabled>
        <label>${html(t('mcpGrants.client'))}<input name="client" required maxlength="64" pattern="[A-Za-z0-9][A-Za-z0-9._\\-]{0,63}"
            title="${html(t('mcpGrants.clientHint'))}" placeholder="codex-desktop"></label>
        <label>${html(t('mcpGrants.expiry'))}<select name="duration">
            ${[15,60,240,1440].map(count => `<option value="${count * 60}">${html(t('mcpGrants.minutes', {count}))}</option>`).join('')}
        </select></label>
        <label>${html(t('mcpGrants.instance'))}<input name="instanceKey" maxlength="43" pattern="[A-Za-z0-9_\\-]{43}" spellcheck="false"></label>
        <label><input type="checkbox" name="sensitive">${html(t('mcpGrants.sensitive'))}</label>
        </fieldset>
        <fieldset disabled><legend>${html(t('mcpGrants.permissions'))}</legend>
        ${choices.map(scope => `<label><input type="checkbox" name="scope" value="${scope}">${scopeLabel(scope)}</label>`).join('')}
        </fieldset><p data-requirements aria-live="polite" hidden></p>
        <button type="submit" disabled>${html(t('mcpGrants.issue'))}</button></form>
        <p role="status"></p><section hidden data-secret><label>${html(t('mcpGrants.secret'))}
            <input readonly spellcheck="false" autocomplete="off"></label>
            <button type="button" data-action="clear">${html(t('mcpGrants.erase'))}</button></section>
        <header><strong>${html(t('mcpGrants.mine'))}</strong><button type="button" data-action="list">${html(t('action.refresh'))}</button></header>
        <ul data-list></ul><button type="button" data-action="audit">${html(t('mcpGrants.audit'))}</button><ul data-events></ul>`;
}

const prerequisites = [
    {scope: 'mail.list', dependent: 'mail.', hint: 'mcpGrants.listRequired'},
    {scope: 'session.catalog.read', dependent: 'session.archive.propose', hint: 'mcpGrants.catalogRequired'},
    {scope: 'swarm.read', dependent: 'swarm.archive.propose', hint: 'mcpGrants.swarmRequired'},
] as const;

function prerequisite(form: HTMLFormElement, rule: typeof prerequisites[number], changed?: HTMLInputElement) {
    const base = form.querySelector<HTMLInputElement>(`[value="${rule.scope}"]`)!;
    const others = [...form.querySelectorAll<HTMLInputElement>(`[name="scope"][value^="${rule.dependent}"]:checked`)]
        .filter(input => input !== base);
    if (changed === base && !base.checked) others.forEach(input => input.checked = false);
    if (changed && others.includes(changed)) base.checked = true;
    return {required: others.some(input => input.checked), selected: base.checked};
}

function checkDependencies(form: HTMLFormElement, changed?: HTMLInputElement) {
    const selected = (scope: McpGrantScope) => form.querySelector<HTMLInputElement>(`[value="${scope}"]`)?.checked;
    const hints: string[] = [];
    let valid = true;
    for (const rule of prerequisites) {
        const {required, selected} = prerequisite(form, rule, changed);
        if (required) hints.push(t(rule.hint));
        if (required && !selected) valid = false;
    }
    const missing = selected('analysis.run') && !selected('mail.read') && !selected('files.read');
    if (missing) hints.push(t('mcpGrants.sourceRequired'));
    const hint = form.querySelector<HTMLElement>('[data-requirements]')!;
    hint.textContent = hints.join(' ');
    hint.hidden = !hints.length;
    return valid && !missing;
}

function status(row: McpGrantInfo) {
    if (row.revokedAt != null) return 'revoked';
    if (row.invalidated) return 'invalidated';
    return row.expiresAt <= Date.now() ? 'expired' : 'active';
}

function grantItem(row: McpGrantInfo, options: Options) {
    const state = status(row), session = row.sessionId === options.sessionId ? options.title : row.sessionId;
    const expires = formatDateTime(new Date(row.expiresAt));
    return `<li><header><strong>${html(row.clientId)}</strong><span>${html(t(`mcpGrants.${state}`))}</span>
        ${state === 'active' ? `<button type="button" data-action="revoke" data-id="${html(row.id)}">${html(t('mcpGrants.revoke'))}</button>` : ''}</header>
        <small>${html(session)} · ${html(row.branch)} · ${html(t('superadmin.confirm.expires', {time: expires}))}</small>
        <div>${row.scopes.map(scopeLabel).join(' · ')}</div>
        ${state==='active' && row.proxyActive?html(t('mcpGrants.connected')):''}
        ${state==='active' && !row.proxyActive && !row.paired && options.mcpGrants.bindProxy && row.sessionId===options.sessionId && row.branch===options.branch
            ? proxyFields(row.id):''}
        ${state==='active' && row.sessionId===options.sessionId && row.branch===options.branch ? releases(row):''}</li>`;
}

function releases(row:McpGrantInfo) {
    return (row.releases??[]).map(info=>`<details>
        <summary>${html(t('mcpGrants.review'))} · ${html(info.tool)} · ${info.bytes} B</summary>
        <bdi>${html(info.resource.replace(/[\u202a-\u202e\u2066-\u2069]/gu,'�'))}</bdi>
        <div>${html(formatDateTime(new Date(info.expiresAt)))}</div>
        <code>${html(info.digest)}</code>
        <button type="button" data-action="release" data-id="${html(info.id)}">${html(t('mcpGrants.release'))}</button>
    </details>`).join('');
}

function proxyFields(id:string) {
    return `<details><summary>${html(t('mcpGrants.proxy'))}</summary>
        <label>${html(t('mcpGrants.project'))}<input autocomplete="off" name="project" maxlength="128"></label>
        <label>${html(t('mcpGrants.profile'))}<input autocomplete="off" name="profile" maxlength="128"></label>
        <label>${html(t('mcpGrants.native'))}<input autocomplete="off" name="native" maxlength="128"></label>
        <button type="button" data-action="bindProxy" data-id="${html(id)}">${html(t('mcpGrants.bind'))}</button>
    </details>`;
}

function auditItem(row: SuperadminResourceSummary) {
    const when = row.updatedAt ? formatDateTime(new Date(row.updatedAt)) : '';
    const fields = [when, row.title, row.subtitle, row.status, row.metadata?.stage,
        row.metadata?.deniedLayer, typeof row.metadata?.durationMs==='number'?row.metadata.durationMs+' ms':'',
        row.metadata?.clientId, row.metadata?.grantId, row.metadata?.operationId, row.metadata?.batchId, row.metadata?.confirmationId];
    return `<li>${html(fields.filter(Boolean).join(' · '))}</li>`;
}

class GrantDialog {
    private readonly dialog = document.createElement('dialog');
    private readonly lifetime = new AbortController();
    private readonly status: HTMLElement;
    private readonly secret: HTMLInputElement;
    private readonly form: HTMLFormElement;
    private busy = false;
    private loaded = false;
    private canIssue = false;
    private rows: McpGrantInfo[] = [];
    private expiry?: ReturnType<typeof setTimeout>;

    constructor(private readonly options: Options) {
        this.dialog.className = 'mcp-grants';
        this.dialog.setAttribute('aria-label', t('mcpGrants.title'));
        this.dialog.innerHTML = markup(options);
        this.status = this.dialog.querySelector('[role=status]')!;
        this.secret = this.dialog.querySelector('[data-secret] input')!;
        this.form = this.dialog.querySelector('form')!;
        this.form.onchange = event => {
            const input = event.target;
            if (input instanceof HTMLInputElement && input.name === 'scope') this.lock(this.busy, input);
        };
        this.form.onsubmit = event => {event.preventDefault(); void this.run('issue');};
    }

    open(signal: AbortSignal, done: () => void) {
        const close = () => {this.clear(); this.dialog.close();};
        signal.addEventListener('abort', close, {once: true});
        this.dialog.addEventListener('close', () => {
            this.lifetime.abort();
            signal.removeEventListener('abort', close);
            this.clear();
            this.dialog.remove();
            done();
        }, {once: true});
        this.dialog.onclick = event => {
            const button = event.target instanceof Element && event.target.closest('button[data-action]');
            if (!(button instanceof HTMLButtonElement)) return;
            const {action, id} = button.dataset;
            if (action === 'close') close();
            else if (action === 'clear') this.clear();
            else if (action === 'release' || action === 'bindProxy' || action === 'list' || action === 'audit' || action === 'revoke') void this.run(action, id);
        };
        window.addEventListener('pagehide', close, {signal: this.lifetime.signal});
        document.body.append(this.dialog);
        this.dialog.showModal();
        void this.run('list');
    }

    private clear() {
        clearTimeout(this.expiry);
        this.secret.value = '';
        this.secret.closest('section')!.hidden = true;
    }

    private lock(busy: boolean, changed?: HTMLInputElement) {
        this.busy = busy;
        this.dialog.querySelectorAll<HTMLButtonElement>('button[data-action]:not([data-action=close])').forEach(button => button.disabled = busy);
        const disabled = busy || !this.loaded || !this.canIssue;
        this.form.querySelectorAll('fieldset').forEach(node => node.disabled = disabled);
        this.form.querySelector('button')!.disabled = disabled || !checkDependencies(this.form, changed);
    }

    private async run(action: Action, id?: string) {
        if (this.busy || !this.dialog.open) return;
        const data = action === 'issue' && this.loaded && this.canIssue ? new FormData(this.form) : undefined;
        if (action === 'issue' && (!data?.has('scope') || !checkDependencies(this.form))) {
            this.status.textContent = t('mcpGrants.select');
            return;
        }
        this.clear();
        this.lock(true);
        this.status.textContent = t('mcpGrants.submit');
        const operationId = randomUUID(), started = performance.now();
        const trace = () => ({operation: 'mcp.grant', operationId, stage: action, durationMs: Math.round(performance.now() - started)});
        try {
            const feedback = await this.request(action, operationId, id, data);
            if (!this.dialog.open) return;
            this.status.textContent = feedback;
            this.dialog.querySelector('[data-list]')!.innerHTML = this.rows.map(row => grantItem(row, this.options)).join('')
                || (this.loaded ? `<li>${html(t('mcpGrants.empty'))}</li>` : '');
            logger.info('mcp.grant', {...trace(), result: 'success'});
        } catch (error) {
            if (!this.dialog.open) return;
            logger.warn('mcp.grant', {...trace(), result: 'failure', code: this.failed(action, error)});
        } finally {this.lock(false);}
    }

    private failed(action: Action, error: unknown) {
        const value = (error as {code?: string})?.code;
        const code = typeof value === 'string' && /^[A-Z][A-Z0-9_]{1,62}$/.test(value) ? value : 'MCP_UNAVAILABLE';
        this.clear();
        if (action !== 'audit' || code === 'EACCES') {
            this.loaded = false;
            this.dialog.querySelector('[data-list]')!.replaceChildren();
            this.dialog.querySelector('[data-events]')!.replaceChildren();
        }
        const mutation = action === 'issue' || action === 'revoke';
        this.status.textContent = mutation && !['EACCES', 'EINVAL', 'EBUSY'].includes(code)
            ? t('mcpGrants.invalid') + ' (' + code + ')' : t('mcpGrants.failed', {code});
        return code;
    }

    private async request(action: Action, operationId: string, id?: string, data?: FormData) {
        const {mcpGrants, port} = this.options, {signal} = this.lifetime;
        if (action === 'release' && id)return this.approve(id,operationId,signal);
        if (action === 'bindProxy' && id) return this.bindProxy(operationId,signal,id);
        if (action === 'issue') return this.issue(operationId, signal, data!);
        if (action === 'audit') {
            const list = this.dialog.querySelector('[data-events]')!;
            list.replaceChildren();
            const page = await port.listResources({kind: 'audit', query: 'mcp', limit: 20});
            signal.throwIfAborted();
            list.innerHTML = page.items.map(auditItem).join('') || `<li>${html(t('mcpGrants.emptyAudit'))}</li>`;
            return '';
        }
        if (action === 'revoke') {
            if (!id || !(await mcpGrants.revoke(id, operationId, signal)).revoked) throw invalid();
            this.rows = this.rows.map(row => row.id === id ? {...row, revokedAt: Date.now()} : row);
            return t('mcpGrants.revoked');
        }
        const {grants, canIssue} = await mcpGrants.list(operationId, signal);
        this.rows = grants;
        this.canIssue = canIssue === true;
        this.loaded = true;
        return this.canIssue ? '' : t('mcpGrants.disabled');
    }

    private async approve(id:string,operationId:string,signal:AbortSignal) {
        const grant=this.rows.find(row=>row.releases?.some(item=>item.id===id));
        const item=grant?.releases?.find(row=>row.id===id);
        if(!grant||!item||!this.options.mcpGrants.release)throw invalid();
        const result=await this.options.mcpGrants.release({id,grantId:grant.id,digest:item.digest,operationId},signal);
        if(!result.approved)throw invalid();
        grant.releases=grant.releases?.filter(row=>row.id!==id);
        return t('mcpGrants.released');
    }

    private async bindProxy(operationId:string,signal:AbortSignal,grantId:string) {
        const button=Array.from(this.dialog.querySelectorAll<HTMLButtonElement>('button[data-action="bindProxy"]'))
            .find(element=>element.dataset.id===grantId);
        const entry=button?.closest('details');
        const projectId=entry?.querySelector<HTMLInputElement>('[name=project]')?.value.trim();
        const nativeSessionId=entry?.querySelector<HTMLInputElement>('[name=native]')?.value.trim() || undefined;
        const nativeProfileId=entry?.querySelector<HTMLInputElement>('[name=profile]')?.value.trim() || undefined;
        if(!!nativeSessionId!==!!nativeProfileId)return t('mcpGrants.profile');
        if(!projectId||!this.options.mcpGrants.bindProxy)return t('mcpGrants.project');
        const result=await this.options.mcpGrants.bindProxy({operationId,grantId,projectId,nativeSessionId,nativeProfileId},signal);
        signal.throwIfAborted();
        if(!/^nmp_[\w-]{43}$/.test(result.token)||!result.endpoint)throw invalid();
        this.rows=this.rows.map(row=>row.id===grantId?{...row,proxyActive:true}:row);
        this.showToken(result.token);
        return t('mcpGrants.endpoint',{endpoint:result.endpoint});
    }

    private async issue(operationId: string, signal: AbortSignal, data: FormData) {
        const {mcpGrants, sessionId, branch, canOperate} = this.options;
        const scopes = MCP_GRANT_SCOPES.filter(scope => data.getAll('scope').includes(scope) && (canOperate || !requiresOperation(scope)));
        if (!this.loaded || !scopes.length) return t('mcpGrants.select');
        const clientId = String(data.get('client')).trim();
        const instanceKey=String(data.get('instanceKey')??'').trim();
        const sensitive=data.has('sensitive'),ttlSeconds=Number(data.get('duration'));
        if(sensitive&&(!instanceKey||ttlSeconds>900))return t('mcpGrants.sensitive');
        const {grant, token} = await mcpGrants.issue({clientId, sessionId, branch, scopes, ttlSeconds, operationId,
            ...(instanceKey && {instanceKey}),...(sensitive && {disclosure:'sensitive' as const})}, signal);
        signal.throwIfAborted();
        if (!this.dialog.open) return '';
        if (!token || grant.clientId !== clientId || grant.sessionId !== sessionId || grant.branch !== branch) throw invalid();
        if (grant.scopes.length !== scopes.length || !scopes.every(scope => grant.scopes.includes(scope))) throw invalid();
        this.rows.unshift(grant);
        this.form.reset();
        this.showToken(token);
        return t('mcpGrants.issued', {client: clientId});
    }

    private showToken(token:string) {
        this.secret.closest('section')!.hidden = false;
        this.secret.value = token;
        this.secret.focus();
        this.secret.select();
        this.expiry = setTimeout(() => this.clear(), 60_000);
    }
}
