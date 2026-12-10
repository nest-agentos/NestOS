import { createModuleLogger, randomUUID, t } from '@nestos/common';
import type {ServerTerminals} from '@nestos/app-contracts/services';
import {UserVmmTerminal} from './user-vmm-terminal';
import type { CellsIdentityManagement } from '@nestos/app-contracts/user-permissions';
import { hasFormChanges } from '@nestos/ui-common';
import { BaseSettingsEditor, type EditorOptions } from '@nestos/ui-common-adapter';
import { UserManagementView, type UserManagementServices, type UserManagementTab } from '@nestos/usermanagement-ui';

const log = createModuleLogger('user-management');

export class UserManagementEditor extends BaseSettingsEditor<CellsIdentityManagement> {
    private view?: UserManagementView;
    private readonly vmmTerminal?: UserVmmTerminal;

    constructor(
        container: HTMLElement,
        service: CellsIdentityManagement,
        options: EditorOptions,
        private readonly initialTab: UserManagementTab = 'users',
        terminals?: ServerTerminals,
    ) {
        super(container, service, options);
        if (terminals?.openVmmShell) this.vmmTerminal = new UserVmmTerminal(container, terminals);
    }

    override async render(): Promise<void> {
        await this.vmmTerminal?.destroy();
        this.view?.destroy();
        const services: UserManagementServices = {
            accounts: this.service.accounts,
            vmms: this.service.vmms,
            modules: this.service.modules,
            modelBudgets: this.service.modelBudgets,
            personalModels: this.service.personalModels,
            cells: typeof this.service.overview === 'function' ? this.service : undefined,
        };
        this.view = new UserManagementView(
            this.container,
            services,
            {
                t: (key, params) => t(key as Parameters<typeof t>[0], params),
                randomUUID: () => randomUUID(),
                log,
                openVmmShell: this.vmmTerminal ? id => {void this.vmmTerminal?.open(id);} : undefined,
                hasFormChanges: element => hasFormChanges(element),
            },
            { initialTab: this.initialTab },
        );
        await this.view.mount();
    }

    override captureRecovery(): unknown {
        const draft = this.view?.captureRecovery() ?? null;
        const forms = this.container.querySelectorAll<HTMLFormElement>(
            '[data-um-panel="users"] form, [data-um-panel="cells"] form, [data-um-header-context] form',
        );
        if ([...forms].some(hasFormChanges) || this.container.querySelector('[data-um-bundle]'))
            throw Object.assign(new Error(t('httpApp.recoveryContentUnsupported')), {code: 'RECOVERY_UNSUPPORTED_EDITOR'});
        return draft;
    }

    override restoreRecovery(snapshot: unknown): void {
        this.view?.restoreRecovery(snapshot);
    }

    override async destroy(): Promise<void> {
        await this.vmmTerminal?.destroy();
        this.view?.destroy();
        this.view = undefined;
        await super.destroy();
    }
}
