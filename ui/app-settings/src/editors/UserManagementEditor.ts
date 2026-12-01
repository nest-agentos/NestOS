import { createModuleLogger, randomUUID, t } from '@nestos/common';
import type { CellsIdentityManagement } from '@nestos/app-contracts/user-permissions';
import { hasFormChanges } from '@nestos/ui-common';
import { BaseSettingsEditor, type EditorOptions } from '@nestos/ui-common-adapter';
import { UserManagementView, type UserManagementServices, type UserManagementTab } from '@nestos/usermanagement-ui';

const log = createModuleLogger('user-management');

export class UserManagementEditor extends BaseSettingsEditor<CellsIdentityManagement> {
    private view?: UserManagementView;

    constructor(
        container: HTMLElement,
        service: CellsIdentityManagement,
        options: EditorOptions,
        private readonly initialTab: UserManagementTab = 'users',
    ) {
        super(container, service, options);
    }

    override async render(): Promise<void> {
        this.view?.destroy();
        const services: UserManagementServices = {
            accounts: this.service.accounts,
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
        this.view?.destroy();
        this.view = undefined;
        await super.destroy();
    }
}
