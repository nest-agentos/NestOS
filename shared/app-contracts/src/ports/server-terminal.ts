/** A live server process belongs to one authenticated browser view. */
export interface ServerTerminal {
    readonly id: string;
    readonly tmux?: TmuxWindows;
    readonly inputHistory?: TerminalInputHistory;
    /** Wake the terminal view when its output cursor advances (optionally inlining small chunks to avoid extra RTTs). */
    onOutput?(listener: (cursor: number, ended: boolean, startOffset?: number, chunk?: string) => void): Promise<() => void>;
    readOutput(cursor: number): Promise<{output: string; cursor: number; truncated: boolean; hasMore?: boolean; exited: boolean; exitCode: number | null}>;
    sendInput(data: string): Promise<void>;
    resizeTerminal(cols: number, rows: number): Promise<void>;
    dispose(): Promise<void>;
}

export interface TmuxWindow { id: string; index: number; name: string; active: boolean; applicationWheel?: boolean }
export interface TmuxPaneSnapshot {text: string; top: number; truncated: boolean}
export interface TmuxPaneHistoryPage extends TmuxPaneSnapshot {
    before?: string;
    /** The application owns the history while its alternate screen is active. */
    alternateScreen?: 'application';
}
export interface TmuxWindows {
    listWindows(): Promise<TmuxWindow[]>;
    selectWindow(id: string): Promise<void>;
    /** Negative scrolls to older output, positive to newer output, and zero returns to live output. */
    scrollHistory?(lines: number): Promise<void>;
    /** Reads a bounded snapshot of the attached session's active pane, with up to historyRows past lines. */
    capturePane?(historyRows?: number): Promise<TmuxPaneSnapshot>;
    /** Reads recent output or an older page from the attached session's active pane. */
    readPaneHistory?(before?: string): Promise<TmuxPaneHistoryPage>;
}
export interface TerminalInputHistory {
    listInputs(): Promise<string[]>;
    saveInput(input: string): Promise<void>;
}

export interface ServerTerminals {
    openTerminal(): Promise<ServerTerminal>;
    openVmmShell?(userId: string): Promise<ServerTerminal>;
    listLocalSessions(): Promise<string[]>;
    attachLocalSession(target: string): Promise<ServerTerminal>;
    listCommands(): Promise<TerminalCommand[]>;
    saveCommand(command: TerminalCommand): Promise<void>;
    deleteCommand(id: string): Promise<void>;
    listHistory(): Promise<string[]>;
}

export interface TerminalCommand { id: string; name: string; command: string }

export interface SshConnection {
    id: string;
    name: string;
    host: string;
    port: number;
    username: string;
    credentialId: string;
    target?: string;
}

export type SshConnectionDraft = Omit<SshConnection, 'id' | 'credentialId'> & {
    id?: string;
    credentialId?: string;
    privateKey?: string;
};

export interface SshHostIdentity {
    host: string;
    port: number;
    fingerprint: string;
    trustedFingerprint?: string;
}

export interface RemoteTerminals {
    listConnections(): Promise<SshConnection[]>;
    saveConnection(draft: SshConnectionDraft): Promise<SshConnection>;
    deleteConnection(id: string): Promise<void>;
    inspectHost(id: string): Promise<SshHostIdentity>;
    confirmHost(id: string, identity: SshHostIdentity): Promise<void>;
    listSessions?(id: string): Promise<string[]>;
    openShell(id: string): Promise<ServerTerminal>;
    attachSession?(id: string, target?: string): Promise<ServerTerminal>;
}
