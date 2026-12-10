import {FSError} from '@nestos/vfs-core';

const failures = {
    SSH_VMM_TARGET_DENIED: ['EACCES', 'SSH is only allowed to the VMM assigned to your account'],
    SSH_VMM_HOST_CHANGED: ['EACCES', 'The assigned VMM host key does not match. Ask the administrator to verify the VMM identity'],
    SSH_UNKNOWN_HOST: ['EACCES', 'Inspect the SSH host and confirm its fingerprint before connecting'],
    SSH_CHANGED_HOST: ['EACCES', 'The SSH host key changed. Verify the new fingerprint with the host administrator before replacing trust'],
    SSH_AUTH_FAILED: ['EACCES', 'SSH authentication failed. Check the SSH username and replace the saved private key if needed'],
    SSH_UNREACHABLE: ['EIO', 'SSH could not connect. Check the hostname, port and network access'],
    SSH_VIEW_CLOSED: ['EIO', 'The terminal view closed. Open the terminal settings again'],
    SSH_REMOTE_TIMEOUT: ['EIO', 'The remote host did not respond in time. Check its load and reconnect'],
    SSH_REMOTE_COMMAND: ['EIO', 'SSH could not run tmux. Check the remote account permissions and shell configuration'],
    SSH_SHELL_REJECTED: ['EIO', 'The SSH server refused an interactive shell. Check the SSH account and PTY permissions'],
    SSH_NO_TMUX: ['ECAPABILITY', 'Install tmux on the SSH host and make it available on the remote PATH'],
    SSH_NO_SESSIONS: ['ENOENT', 'Start a tmux session as the SSH user, then refresh the session list'],
    SSH_TARGET_GONE: ['ENOENT', 'The selected tmux session is unavailable. Refresh the session list and select an existing session'],
    SSH_TMUX_WINDOW: ['EIO', 'The remote tmux window is unavailable. Refresh the window list'],
    SSH_DISCONNECTED: ['EIO', 'The SSH connection ended. Reconnect to continue'],
    SSH_IO_FAILED: ['EIO', 'The SSH terminal could not exchange data. Reconnect to continue'],
} as const;

export class SshError extends FSError {
    constructor(readonly category: keyof typeof failures) { super(failures[category][0], failures[category][1]); }
}
