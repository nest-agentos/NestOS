import './chain-elements.css';

export type SwarmButtonVariant = 'primary' | 'secondary' | 'ghost' | 'warning' | 'danger';
export const chainElement = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    return element;
};
export function chainButton(label: string, action: () => void, variant: SwarmButtonVariant = 'secondary'): HTMLButtonElement {
    const button = chainElement('button', label);
    button.type = 'button'; button.onclick = action;
    button.className = `swarm-btn swarm-btn--${variant}`;
    return button;
}
export function label(text: string, control: HTMLElement): HTMLLabelElement {
    const element = chainElement('label');
    element.className = 'swarm-field';
    const caption = chainElement('span', text);
    caption.className = 'swarm-field__label';
    element.append(caption, control);
    return element;
}
