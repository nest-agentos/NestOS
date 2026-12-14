export function withDialogMock(run: () => Promise<void>) {
    const prototype = HTMLDialogElement.prototype;
    const show = Object.getOwnPropertyDescriptor(prototype, 'showModal'), close = Object.getOwnPropertyDescriptor(prototype, 'close');
    Object.defineProperty(prototype, 'showModal', {configurable: true, value(this: HTMLDialogElement) {this.open = true;}});
    Object.defineProperty(prototype, 'close', {configurable: true, value(this: HTMLDialogElement) {this.open = false;}});
    return run().finally(() => {
        if (show) Object.defineProperty(prototype, 'showModal', show); else Reflect.deleteProperty(prototype, 'showModal');
        if (close) Object.defineProperty(prototype, 'close', close); else Reflect.deleteProperty(prototype, 'close');
    });
}
