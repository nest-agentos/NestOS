export function showAuditNavigation(available: boolean) {
    const items = document.querySelectorAll<HTMLElement>('[data-admin-audit]');
    items.forEach(item => {item.hidden = !available;});
    return () => items.forEach(item => {item.hidden = true;});
}
