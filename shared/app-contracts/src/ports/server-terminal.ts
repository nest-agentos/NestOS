/** A live server process belongs to one authenticated browser view. */
export interface ServerTerminal {
    readonly id: string;
    readOutput(cursor: number): Promise<{output: string; cursor: number; truncated: boolean; exited: boolean; exitCode: number | null}>;
    sendInput(data: string): Promise<void>;
    resizeTerminal(cols: number, rows: number): Promise<void>;
    dispose(): Promise<void>;
}

export interface ServerTerminals {
    openTerminal(): Promise<ServerTerminal>;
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
    listSessions(id: string): Promise<string[]>;
    attachSession(id: string, target?: string): Promise<ServerTerminal>;
}
