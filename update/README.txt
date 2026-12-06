# Rush Desk update

The rebuilt program is staged here because Windows locks `..\RushDesk.exe` while Rush Desk is open.

1. In Rush Desk, open **Accounts → Quit Rush Desk** (do not just close the window).
2. Double-click **install-update.cmd**.
3. The script replaces `..\RushDesk.exe` and starts the updated app.

This build adds the **Accounts** tab: log into several accounts, then the bot sends each
request with a random active account. Turning an account off keeps it signed in but stops it
being used.

If Rush Desk is still running, the script stops and asks you to quit it first, so an active
rush session is never interrupted.
