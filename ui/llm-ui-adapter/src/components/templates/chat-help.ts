/** The menu frame and its content are shared by both composer implementations. */
export function renderHelpPanel(): string {
    return `
            <div class="llm-input__help-panel" style="display:none;" role="dialog" aria-label="ChatInput help">
                <div class="llm-input__help-header">
                    <span class="llm-input__help-title">How to use</span>
                    <button class="llm-input__help-close" title="Close help (Esc)">×</button>
                </div>
                <div class="llm-input__help-body"></div>
            </div>
        `;
}

const fileReferences = `
            <section class="llm-input__help-section">
                <h3 class="llm-input__help-section-title">@ File References</h3>
                <table class="llm-input__help-table">
                    <tr><td><kbd>@filename</kbd></td><td>Type @ to open file picker</td></tr>
                    <tr><td>Select a file</td><td>Inserts <code>[file.md](./path)</code> → AI reads its content</td></tr>
                    <tr><td>Images</td><td>Inserts <code>![img.png](./path)</code> → sent as vision attachment</td></tr>
                </table>
            </section>`;

const shortcuts = `
            <section class="llm-input__help-section">
                <h3 class="llm-input__help-section-title">⌨ Keyboard Shortcuts</h3>
                <table class="llm-input__help-table">
                    <tr><td><kbd>Enter</kbd></td><td>Send message</td></tr>
                    <tr><td><kbd>Shift+Enter</kbd></td><td>New line</td></tr>
                    <tr><td><kbd>↑</kbd> <span class="llm-input__help-dim">(empty input)</span></td><td>Browse prompt history</td></tr>
                    <tr><td><kbd>Ctrl+R</kbd></td><td>Search prompt history</td></tr>
                    <tr><td><kbd>Esc</kbd></td><td>Close active panel</td></tr>
                    <tr><td><kbd>Cmd+K</kbd></td><td>Toggle navigation panel</td></tr>
                    <tr><td><kbd>Cmd+↑↓</kbd></td><td>Navigate between messages</td></tr>
                </table>
            </section>

            <section class="llm-input__help-section">
                <h3 class="llm-input__help-section-title">/ Slash Commands</h3>
                <p class="llm-input__help-section-desc">Type <kbd>/</kbd> to open the command picker.</p>
                <table class="llm-input__help-table">
                    <tr><th colspan="2" class="llm-input__help-group">Chat</th></tr>
                    <tr><td><kbd>/add-dir</kbd> &lt;dir&gt; [r|w]</td><td>挂载目录，默认读写；r 只读，w 读写</td></tr>
                    <tr><td><kbd>/set-home</kbd> &lt;dir&gt;</td><td>设置默认目录，不自动挂载</td></tr>
                    <tr><td><kbd>/new</kbd> [title]</td><td>Start a new chat</td></tr>
                    <tr><td><kbd>/retry</kbd></td><td>Regenerate last response</td></tr>
                    <tr><td><kbd>/continue</kbd></td><td>Continue generation</td></tr>
                    <tr><td><kbd>/reedit</kbd></td><td>Re-edit last message</td></tr>
                    <tr><td><kbd>/delete</kbd></td><td>Delete last message pair</td></tr>
                    <tr><td><kbd>/clear</kbd></td><td>Clear conversation</td></tr>

                    <tr><th colspan="2" class="llm-input__help-group">Refine</th></tr>
                    <tr><td><kbd>/shorter</kbd> <kbd>/longer</kbd></td><td>Adjust response length</td></tr>
                    <tr><td><kbd>/simplify</kbd></td><td>Simplify last response</td></tr>
                    <tr><td><kbd>/summarize</kbd></td><td>Summarize last response</td></tr>

                    <tr><th colspan="2" class="llm-input__help-group">View</th></tr>
                    <tr><td><kbd>/fold</kbd> <kbd>/foldall</kbd></td><td>Fold current / all messages</td></tr>
                    <tr><td><kbd>/top</kbd> <kbd>/bottom</kbd></td><td>Scroll to top / bottom</td></tr>
                    <tr><td><kbd>/nav</kbd></td><td>Toggle navigation panel</td></tr>

                    <tr><th colspan="2" class="llm-input__help-group">Export</th></tr>
                    <tr><td><kbd>/copy</kbd></td><td>Copy all as Markdown</td></tr>
                    <tr><td><kbd>/export</kbd></td><td>Export conversation</td></tr>

                    <tr><th colspan="2" class="llm-input__help-group">Branch</th></tr>
                    <tr><td><kbd>/branch</kbd></td><td>Create branch</td></tr>
                    <tr><td><kbd>/switch</kbd> &lt;name&gt;</td><td>Switch branch</td></tr>
                    <tr><td><kbd>/branchprev</kbd> <kbd>/branchnext</kbd></td><td>Cycle branches</td></tr>
                    <tr><td><kbd>/branches</kbd></td><td>List all branches</td></tr>

                    <tr><th colspan="2" class="llm-input__help-group">Settings</th></tr>
                    <tr><td><kbd>/agent</kbd> &lt;id&gt;</td><td>Switch agent</td></tr>
                    <tr><td><kbd>/model</kbd> &lt;id&gt;</td><td>Override model</td></tr>
                    <tr><td><kbd>/context-length</kbd> &lt;n&gt;</td><td>Set context length (0 = none, -1 = all)</td></tr>
                    <tr><td><kbd>/fresh</kbd></td><td>Clear context (fresh start)</td></tr>
                </table>
            </section>

            `;
const footer = `

            <p class="llm-input__help-footer">
                Tip: type <kbd>/</kbd> in the input to browse all commands interactively.
            </p>
        `;

export function renderHelpContent(hasFiles: boolean): string {
    return shortcuts + (hasFiles ? fileReferences : '') + footer;
}
