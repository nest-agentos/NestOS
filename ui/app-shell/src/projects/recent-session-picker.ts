import {resolveBrowserTarget, sessionMonitorLimit} from '@nestos/app-contracts';
import type {ProjectFolder, RecentProjectSessions, SessionMonitorInterest, SessionMonitorResult} from '@nestos/app-contracts/services';
import {t} from '@nestos/common';
import {mountSessionMonitor} from './session-monitor';

type Options = {
    projects: ProjectFolder[];
    signal: AbortSignal;
    read(ids: string[]): Promise<RecentProjectSessions>;
    transcript(interests: SessionMonitorInterest[]): Promise<SessionMonitorResult[]>;
    observe(listener: (id?: string) => void): () => void;
    open(path: string): Promise<void>;
    report(error: unknown): void;
};

function button(label: string, run: () => void) {
    const element = document.createElement('button');
    element.type = 'button'; element.textContent = label; element.onclick = run;
    return element;
}

function checkbox(name: string, checked: boolean, change: (checked: boolean) => void) {
    const label = document.createElement('label'), input = document.createElement('input');
    input.type = 'checkbox'; input.checked = checked; input.onchange = () => change(input.checked);
    label.append(input, document.createTextNode(name));
    return label;
}

export function showRecentSessionPicker(options: Options): void {
    if (!options.signal.aborted) new RecentSessionPicker(options).show();
}

class RecentSessionPicker {
    private readonly dialog = document.createElement('dialog');
    private readonly projects = document.createElement('fieldset');
    private readonly results = document.createElement('div');
    private readonly status = document.createElement('p');
    private readonly chosen = new Set<string>();
    private readonly selected = new Map<string, {sessionId: string; path: string; title: string; activityAt: number}>();
    private readonly names: Map<string, string>;
    private readonly load = button(t('workbench.monitor.listRecent'), () => {void this.loadRecent();});
    private readonly monitor = button(t('workbench.monitor.heading'), () => this.showMonitor());
    private stop?: () => void;
    private revision = 0;

    constructor(private readonly options: Options) {
        this.names = new Map(options.projects.map(project => [project.project.id, project.displayName ?? project.name]));
    }
    show() {
        const title = t('workbench.monitor.recentProjects');
        this.dialog.className = 'project-dialog recent-session-picker';
        this.dialog.setAttribute('aria-label', title);
        this.dialog.oncancel = event => {event.preventDefault(); this.close();};
        const heading = document.createElement('h2'), legend = document.createElement('legend');
        heading.textContent = title; legend.textContent = t('workbench.monitor.chooseProjects');
        this.projects.className = 'recent-session-picker__projects';
        this.projects.append(legend, ...Array.from(this.names, ([id, name]) => checkbox(name, false, checked => this.chooseProject(id, checked))));
        this.status.setAttribute('role', 'status');
        this.chooseProject('', false);
        this.dialog.append(heading, button(t('action.close'), this.close), this.projects, this.load, this.status, this.results);
        this.options.signal.addEventListener('abort', this.close, {once: true});
        document.body.append(this.dialog);
        this.dialog.showModal();
    }
    private chooseProject(id: string, checked: boolean) {
        if (checked) this.chosen.add(id); else this.chosen.delete(id);
        this.stop?.();
        ++this.revision;
        this.load.disabled = !this.chosen.size;
        this.status.textContent = '';
        this.results.replaceChildren();
        this.selected.clear();
    }
    private async loadRecent() {
        this.stop?.();
        const revision = ++this.revision;
        this.load.disabled = true;
        this.status.textContent = t('workbench.monitor.loading');
        try {
            const value = await this.options.read([...this.chosen]);
            if (revision === this.revision) this.render(value);
        } catch (error) {
            if (revision === this.revision) this.status.textContent = t('workbench.monitor.failedRead', {code: String((error as {code?: string})?.code ?? 'RECENT_SESSIONS_READ_FAILED')});
        } finally {if (revision === this.revision) this.load.disabled = false;}
    }
    private render(value: RecentProjectSessions) {
        this.selected.clear();
        this.updateLimit();
        const list = document.createElement('ol');
        list.className = 'recent-session-picker__list';
        list.append(...value.sessions.map(session => this.row(session)));
        this.results.replaceChildren(this.monitor, list);
        this.monitor.hidden = !value.sessions.length;
        this.status.textContent = value.failures.map(({projectId, code}) => `${this.names.get(projectId) ?? projectId} (${code})`).join(' · ')
            || (!value.sessions.length ? t('workbench.monitor.noRecent') : '');
    }
    private row(session: RecentProjectSessions['sessions'][number]) {
        const row = document.createElement('li'), target = resolveBrowserTarget(session.path);
        const caption = [session.title, this.names.get(session.projectId), session.activityAt ? new Date(session.activityAt).toLocaleString() : ''].filter(Boolean).join(' · ');
        row.append(checkbox(caption, false, checked => {
            if (checked) this.selected.set(session.path, {...session, sessionId: target.kind === 'session' ? target.sessionId : session.path});
            else this.selected.delete(session.path);
            this.updateLimit();
        }));
        row.append(button(t('workbench.monitor.openSession'), () => {void this.open(session.path);}));
        return row;
    }
    private updateLimit() {
        this.monitor.disabled = this.selected.size < 1 || this.selected.size > sessionMonitorLimit;
        this.monitor.textContent = t('workbench.monitor.showSelected', {limit: sessionMonitorLimit});
    }
    private showMonitor() {
        this.stop?.();
        const sessions = [...this.selected.values()].sort((a, b) => b.activityAt - a.activityAt || a.path.localeCompare(b.path));
        this.stop = mountSessionMonitor(this.results, sessions, this.options.transcript,
            path => this.open(path), () => this.dialog.open, this.options.observe);
    }
    private async open(path: string) {
        this.close();
        try {await this.options.open(path);} catch (error) {this.options.report(error);}
    }
    private readonly close = () => {
        ++this.revision;
        this.stop?.();
        this.options.signal.removeEventListener('abort', this.close);
        this.dialog.close();
        this.dialog.remove();
    };
}
