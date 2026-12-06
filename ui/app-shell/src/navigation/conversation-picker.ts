import {t} from '@nestos/common';
import type {ProjectFolder} from '@nestos/app-contracts/services';
import './conversation-picker.css';

export interface ConversationChoice {resource: string; title: string; project?: string}
interface Options {
    signal: AbortSignal;
    projects: ProjectFolder[];
    query: string;
    read(projects: ProjectFolder[], query: string): Promise<{choices: ConversationChoice[]; warning?: string}>;
    open(resource: string): Promise<void>;
}

export function showConversationPicker(options: Options): void {
    options.signal.throwIfAborted();
    const picker = new ConversationPicker(options);
    picker.show();
}

class ConversationPicker {
    private readonly dialog = document.createElement('dialog');
    private readonly project = document.createElement('select');
    private readonly query = document.createElement('input');
    private readonly status = document.createElement('p');
    private readonly results = document.createElement('ul');
    private revision = 0;
    private opening = false;

    constructor(private readonly options: Options) {}

    show(): void {
        const title = document.createElement('h2');
        title.textContent = t('conversationNavigation.choose');
        this.dialog.className = 'conversation-picker';
        this.dialog.setAttribute('aria-label', title.textContent);
        this.status.setAttribute('role', 'status');
        this.dialog.append(title, this.form(), this.status, this.results, this.button(t('action.close'), () => this.dialog.close()));
        this.dialog.addEventListener('close', this.close, {once: true});
        this.options.signal.addEventListener('abort', this.close, {once: true});
        document.body.append(this.dialog);
        this.dialog.showModal();
        this.query.focus();
        void this.load();
    }

    private form(): HTMLFormElement {
        const form = document.createElement('form');
        this.project.setAttribute('aria-label', t('conversationNavigation.project'));
        this.project.add(new Option(t('conversationNavigation.allProjects'), ''));
        for (const project of this.options.projects) this.project.add(new Option(project.displayName ?? project.name, project.project.id));
        this.project.onchange = () => {void this.load();};
        this.query.type = 'search';
        this.query.maxLength = 160;
        this.query.value = this.options.query;
        this.query.placeholder = t('workbench.monitor.searchSessions');
        this.query.setAttribute('aria-label', this.query.placeholder);
        const submit = this.button(t('conversationNavigation.search'));
        submit.type = 'submit';
        form.append(this.project, this.query, submit);
        form.onsubmit = event => {event.preventDefault(); void this.load();};
        return form;
    }

    private async load(): Promise<void> {
        if (this.opening) return;
        const revision = ++this.revision;
        this.results.replaceChildren();
        const projects = this.project.value ? this.options.projects.filter(row => row.project.id === this.project.value) : this.options.projects;
        this.status.textContent = t(projects.length ? 'status.loading' : 'conversationNavigation.noProject');
        if (!projects.length) return;
        try {
            const {choices, warning} = await this.options.read(projects, this.query.value.trim());
            if (revision !== this.revision) return;
            this.status.textContent = warning ?? (choices.length ? '' : t('conversationNavigation.empty'));
            this.results.replaceChildren(...choices.map(choice => this.row(choice)));
        } catch (error) {
            if (revision === this.revision) this.status.textContent = (error as Error).message;
        }
    }

    private row(choice: ConversationChoice): HTMLLIElement {
        const item = document.createElement('li');
        const button = this.button(choice.title, () => {void this.open(choice.resource);});
        if (choice.project) {
            const project = document.createElement('small');
            project.textContent = choice.project;
            button.append(project);
        }
        item.append(button);
        return item;
    }

    private async open(resource: string): Promise<void> {
        if (this.opening || !this.dialog.open) return;
        this.opening = true;
        this.dialog.inert = true;
        try {
            await this.options.open(resource);
            if (this.dialog.open) this.dialog.close();
        } catch (error) {
            this.status.textContent = (error as Error).message;
        } finally {
            this.opening = false;
            this.dialog.inert = false;
        }
    }

    private readonly close = (): void => {
        this.revision++;
        this.options.signal.removeEventListener('abort', this.close);
        if (this.dialog.open) this.dialog.close();
        this.dialog.remove();
    };

    private button(label: string, run?: () => void): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        if (run) button.onclick = run;
        return button;
    }
}
