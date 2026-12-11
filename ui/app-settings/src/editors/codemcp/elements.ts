export function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    return node;
}
export function button(text: string, click: () => Promise<void>, disabled = false) {
    const node = element('button', text);
    node.type = 'button'; node.className = 'settings-btn'; node.disabled = disabled; node.onclick = () => void click();
    return node;
}
export function label(text: string, control: HTMLElement) {
    const node = element('label', text + ' '); node.append(control); return node;
}
export const errorCode = (error: unknown) => error instanceof Error ? error.message : 'CODEMCP_FAILED';
