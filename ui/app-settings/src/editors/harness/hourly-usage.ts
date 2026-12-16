import {getLocale, t} from '@nestos/common';
import type {ProjectRemoteMountPort} from '@nestos/app-contracts/services';

type Port = Pick<ProjectRemoteMountPort,'hourlyProjects'|'projectHourlyUsage'>;
type Report = Awaited<ReturnType<NonNullable<Port['projectHourlyUsage']>>>[number];
type Row = Report['rows'][number];
type Sum = {input: number; output: number; read: number; write: number; total: number; cost: number | null};

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = '') {
    const node = document.createElement(tag);
    node.textContent = text;
    node.className = className;
    return node;
}
function group(rows: Row[], key: (row: Row) => string) {
    const sums = new Map<string,Sum>();
    for (const row of rows) {
        const k = key(row), tokens = row.tokens;
        const sum = sums.get(k) ?? {input:0,output:0,read:0,write:0,total:0,cost:0};
        sum.input += tokens.inputTokens;
        sum.output += tokens.outputTokens;
        sum.read += tokens.cacheReadTokens;
        sum.write += tokens.cacheWriteTokens;
        sum.total = sum.input + sum.output + sum.read + sum.write;
        sum.cost = sum.cost === null || row.costUsd === null ? null : sum.cost + row.costUsd;
        sums.set(k,sum);
    }
    return [...sums];
}
const count = (n:number) => n.toLocaleString(getLocale());
const usd = (n:number|null) => n === null ? t('settings.cost.hourlyUnknown') :
    n.toLocaleString(getLocale(),{style:'currency',currency:'USD',maximumFractionDigits:6});

function table(title:string, data:[string,Sum][]) {
    const details = element('details'), wrapper = element('div','','cost-table-wrapper');
    const grid = element('table','','cost-table'), header = grid.createTHead().insertRow();
    for (const label of [title,'Tokens',t('settings.cost.hourlyInOut'),t('settings.cost.hourlyCache'),t('settings.cost.hourlyCost')])
        header.append(element('th',label));
    const body = grid.createTBody();
    wrapper.append(grid);
    details.append(element('summary',title+' · '+data.length),wrapper);
    details.ontoggle = () => {
        if (!details.open || body.childElementCount) return;
        for (const [key,sum] of data) {
            const row = body.insertRow();
            const values = [key,count(sum.total),count(sum.input)+' / '+count(sum.output),count(sum.read)+' / '+count(sum.write),usd(sum.cost)];
            for (const value of values) row.insertCell().textContent = value;
        }
    };
    return details;
}
function showQuota(root:HTMLElement,report:Report) {
    const sample=report.quotaSample, quota=sample?.quota;
    if (!sample || !quota) {
        root.append(element('p',t(report.quotaOnly ? 'settings.cost.noQuota' : 'settings.cost.unknownQuota')));
        return;
    }
    root.append(element('strong',t('settings.cost.quotaAt',{time:new Date(sample.observedAt).toLocaleString(getLocale())})));
    for (const row of quota.windows) {
        const window=row.windowMinutes ? t('harness.metricsWindow',{minutes:count(row.windowMinutes)}) : row.id;
        const used=row.usedPercent;
        const value=used==null ? window : t('harness.metricsQuotaValue',{window,used:count(used),remaining:count(100-used)});
        const reset=row.resetsAt ? t('harness.metricsReset',{time:new Date(row.resetsAt).toLocaleString(getLocale())}) : '';
        const status=row.status ? t(`harness.metricsStatus.${row.status}`) : '';
        root.append(element('p',[value,status,reset].filter(Boolean).join(' · ')));
    }
    if (quota.creditBalance!=null) root.append(element('p',t('harness.metricsCredits',{balance:quota.creditBalance})));
    if (quota.unlimited) root.append(element('p',t('harness.metricsUnlimited')));
}
function summary(report:Report, project:string) {
    const root = element('section'), {rows,profileId,code} = report;
    const sum = group(rows,()=>profileId)[0]?.[1];
    const stats = sum ? [count(sum.total)+' tokens',usd(sum.cost)] : [];
    root.append(element('strong',[project,profileId,...stats].join(' · ')));
    if (report.observedAt) root.append(element('p',t('harness.budgetFetched',{time:new Date(report.observedAt).toLocaleString(getLocale())})));
    if (code) root.append(element('p',code==='ECAPABILITY' ? t('settings.cost.hourlyUnsupported') : code));
    if (report.incomplete) root.append(element('p',t('settings.cost.hourlyPartial',{count:report.incomplete})));
    if (report.truncated) root.append(element('p',t('settings.cost.hourlyLimit')));
    showQuota(root,report);
    if (report.quotaOnly) root.append(element('p',t('settings.cost.quotaOnly')));
    else if (!rows.length && !code) root.append(element('p',t('settings.cost.hourlyEmpty')));
    if (!sum) return root;
    const sessions = group(rows,r=>r.sessionId).sort((a,b)=>b[1].total-a[1].total);
    const rank = table(t('settings.cost.hourlyRank'),sessions);
    if (sessions.length <= 20) rank.open = true;
    root.append(rank,table(t('settings.cost.hourlyHour'),group(rows,r=>new Date(r.hour).toISOString().slice(0,13).replace('T',' ')+':00 UTC')),
        table(t('settings.cost.hourlyModel'),group(rows,r=>[r.providerId,r.modelId].filter(Boolean).join(' / ') || '—')));
    return root;
}
export function mountHourlyUsage(root:HTMLElement, cells:Port) {
    const project = element('select','','cost-filters__provider'), button = element('button',t('settings.cost.hourlyRefresh'),'settings-btn settings-btn--secondary');
    const bar = element('div','','cost-fold__bar'), output = element('div','','cost-harness-list');
    project.setAttribute('aria-label',t('settings.cost.hourlyProject'));
    button.type = 'button';
    bar.append(project,button);
    output.setAttribute('aria-live','polite');
    root.replaceChildren(element('p',t('settings.cost.accountScope'),'cost-fold__hint'),
        element('p',t('settings.cost.hourlyHint'),'cost-fold__hint'),bar,output,element('h3',t('settings.cost.hourlyOpen'),'cost-section__title'));
    let generation = 0, from = 0, until = 0;
    const refresh = async (catalog = false) => {
        const current = ++generation;
        await load(cells,project,output,from,until,catalog,()=>current===generation);
    };
    project.onchange = () => void refresh();
    button.onclick = () => void refresh(true);
    return {load(start:number,end:number){from=start;until=end;void refresh();},
        dispose(){generation++;project.onchange=null;button.onclick=null;root.replaceChildren();}};
}
async function load(cells:Port,project:HTMLSelectElement,output:HTMLElement,from:number,until:number,catalog:boolean,current:()=>boolean) {
    output.textContent = t('settings.cost.loading');
    try {
        if (catalog || !project.value) {
            const options = await cells.hourlyProjects!();
            if (!current()) return;
            const previous = project.value;
            project.replaceChildren(...options.map(p => new Option(p.name,p.id,false,p.id===previous)));
        }
        if (!project.value) {output.textContent=t('settings.cost.hourlyNone');return;}
        const reports = await cells.projectHourlyUsage!(project.value,from,until);
        if (current()) output.replaceChildren(...(reports.length ? reports.map(report => summary(report, project.selectedOptions[0]?.text || project.value)) : [t('settings.cost.hourlyUnsupported')]));
    } catch (error) {
        const code = (error as {code?:string})?.code;
        if (current()) output.textContent = [t('settings.cost.hourlyRetry'),code && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : ''].join(' ');
    }
}
