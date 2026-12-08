# Doomsday ticket watcher

A small Windows PowerShell watcher for **Avengers: Doomsday** at Star Cineplex. It checks the cinema's public movie and show APIs every 90 seconds, alerts by email and Telegram when tickets are actually on sale, and opens the earliest eligible official seat page.

The watcher only considers shows that:

- belong to Star Cineplex and match the official `avengers-doomsday` listing;
- are dated today or later in Bangladesh time;
- start at or after 12:00 PM Bangladesh time;
- have `Selling` status and at least one online seat.

It does not sign in, solve CAPTCHA, bypass queues, hold seats, or pay. You complete sign-in, seat selection, and the bKash payment yourself. It uses no browser automation and stores no account or notification details in files. The process must remain running for checks and alerts to continue.

## Requirements

- Windows PowerShell 5.1 or later
- A Star Cineplex account for checkout
- A Telegram bot token and chat ID
- SMTP access for your email provider (usually an app password, not your normal account password)

## Configure notifications

Set these variables in the same PowerShell window before starting the watcher. Values exist only in that PowerShell process unless you deliberately save them elsewhere.

```powershell
$env:DOOMSDAY_EMAIL_TO = 'you@example.com'
$env:DOOMSDAY_EMAIL_FROM = 'sender@example.com'
$env:DOOMSDAY_SMTP_SERVER = 'smtp.example.com'
$env:DOOMSDAY_SMTP_PORT = '587'
$env:DOOMSDAY_SMTP_USER = 'sender@example.com'
$env:DOOMSDAY_SMTP_PASSWORD = 'your-provider-app-password'
$env:DOOMSDAY_TELEGRAM_BOT_TOKEN = 'your-bot-token'
$env:DOOMSDAY_TELEGRAM_CHAT_ID = 'your-chat-id'
```

Create a Telegram bot with BotFather, start a chat with that bot, and obtain your chat ID before running the watcher. Keep both tokens/passwords private; do not paste them into source files or commit them.

## Run

From this folder:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\watch-doomsday.ps1
```

Each qualifying show will be listed in both alerts with its own official seat-page link. The watcher opens the earliest qualifying seat page once when new tickets appear. The check interval can be changed with `-PollSeconds` (30–3600 seconds):

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\watch-doomsday.ps1 -PollSeconds 60
```

To check the live public API once without sending alerts or opening a browser:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\watch-doomsday.ps1 -Once -DryRun
```

Run the local filtering tests with:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\tests\watch-doomsday.tests.ps1
```

For a hosted, once-per-minute option with Telegram and email notifications plus a status dashboard, see the [Cloudflare deployment guide](./cloudflare/README.md).

`-ExecutionPolicy Bypass` applies only to the launched PowerShell process; it does not change your machine's policy. The official site currently lists Avengers: Doomsday as coming soon, with a Bangladesh release date of December 18, 2026. The watcher does not rely on that date: if Star Cineplex publishes an eligible show earlier, it can alert for it.
