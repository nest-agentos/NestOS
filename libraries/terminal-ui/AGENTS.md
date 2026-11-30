# @nestos/terminal-ui

Reusable browser terminal with injected PTY and command storage ports. It has no dependency on the settings page, HTTP host or vfs-core. Preserve bounded output, close/failure handling and the rule that input is never automatically replayed. History selection must not submit input; do not log command text or terminal output. Keep xterm and addon-fit as package dependencies.

The host may inject a tmux window port and an input history port on the terminal lease. The widget suspends output and window reads when hidden, and preserves the input draft through reconnection. Raw xterm input never enters the widget’s input history. The composer sends only on explicit submission.
