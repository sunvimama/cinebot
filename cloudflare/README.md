# Cloudflare-hosted Doomsday watcher

This Worker includes a status dashboard and public email signup. It checks Star Cineplex's public catalogue and show API **every minute, 24 hours a day**, then sends Telegram and email alerts for newly listed, on-sale Avengers: Doomsday shows. Email is sent by your Google account through a small Apps Script relay; you do not need to buy a domain. It checks at midnight, 10:00 AM, and every minute between and after those times; these are not one-time checks or limited monitoring windows. It only includes future shows starting at or after 12:00 PM Bangladesh time, with online seats available.

Each person can subscribe with their own email, verify it, and optionally connect their private Telegram chat by opening the bot and pressing **Start**. The Worker does not collect phone numbers. Subscriber records are limited to 50, including unconfirmed signups.

It does not sign in, solve human checks, reserve seats, select seats, or pay. The alerts link to Star Cineplex's official seat page. For example, if the API updates at 10:10:10 AM just after a scheduled check, the next check should detect it around 10:11 AM. A one-minute schedule means detection may take up to about one minute **after the public API reflects a sale**, plus any delay in Star Cineplex publishing it and notification delivery. It cannot guarantee a same-second alert.

If sending an owner Telegram alert or the email relay fails, that channel is left pending and tried again on the next scheduled check. If a provider accepted a message but its response was lost, a retry can produce a duplicate. Keeping both Telegram and email working provides two independent delivery paths, but neither a cron service nor messaging providers can guarantee 100% delivery.

Cloudflare Workers Free currently allows 100,000 requests and 1,000 KV writes per day. The Worker checks 1,440 times per day, while the dashboard status snapshot is saved at most once every five minutes (about 288 writes/day), leaving room for up to 50 email/Telegram subscriber records. Cloudflare Free allows 10 ms CPU per invocation; check the Worker logs after deployment for any limit errors. Cron changes can take several minutes to propagate.

## Requirements

- A Cloudflare account with Workers enabled
- Node.js and npm
- A Telegram bot token and chat ID
- A Google account for sending email through Apps Script
- A Cloudflare Turnstile widget for the public signup form

Telegram is the no-cost primary alert channel. Telegram bots cannot place voice calls. A phone call requires a telephony provider; Twilio lists outbound calls to Bangladesh mobile at $0.06/minute. Trial credits may be available, but a trial is not a permanent free calling service. You can set a loud Telegram notification sound on your phone instead.

## 1. Create your Telegram bot

1. In Telegram, open [@BotFather](https://t.me/BotFather), send `/newbot`, and follow its prompts.
2. Copy the HTTP API token BotFather returns. Keep it private.
3. Open your new bot using its `t.me/<bot-username>` link and press **Start** (or send `/start`).
4. In a local PowerShell window, get your private chat ID. The token is read into a variable so it is not part of the command text/history:

```powershell
$token = Read-Host 'Paste the BotFather token locally'
$updates = Invoke-RestMethod -Uri "https://api.telegram.org/bot$token/getUpdates"
$chatId = $updates.result |
    Where-Object { $_.message.chat.type -eq 'private' } |
    Select-Object -Last 1 |
    ForEach-Object { $_.message.chat.id }
$chatId
Remove-Variable token,updates
```

Save the number printed as your chat ID. If nothing prints, send `/start` to your bot and run the commands again. Your Telegram phone number is not needed.

## 2. Set up email sending with Google Apps Script

This sends mail from the Google account that owns the script to the recipient address you configure. Google Apps Script has daily email-recipient quotas; Google's current consumer-account limit is 100 recipients per day and may change. That is ample for occasional ticket alerts. See [Google's Apps Script quotas](https://developers.google.com/apps-script/guides/services/quotas).

1. Open [Google Apps Script](https://script.google.com/) while signed into the Google account you want to send from. Create a new project.
2. Replace the starter code with the contents of `google-apps-script/Code.gs` from this project, then save.
3. In **Project Settings → Script Properties**, add:
   - `EMAIL_TO` — the inbox that should receive alerts.
   - `EMAIL_WEBHOOK_SECRET` — a long random secret. Generate one locally in PowerShell:

```powershell
$bytes = New-Object byte[] 32
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$rng.GetBytes($bytes)
$emailWebhookSecret = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+','-').Replace('/','_')
$emailWebhookSecret
$rng.Dispose()
```

Keep the secret private. You will enter the same value into the Apps Script property and Cloudflare secret prompt; do not send it in chat or commit it.

4. In the Apps Script editor, select `authorizeEmail` and click **Run**. Review and approve Google's email-sending permission.
5. Click **Deploy → New deployment**, select **Web app**, choose **Execute as: Me** and **Who has access: Anyone**, then deploy. Copy the deployment URL ending in `/exec`. The endpoint is publicly reachable, so the secret is required to authorize sends; never share the URL and secret together.
6. If you later change the script code, deploy a new version of the web app.

## 3. Configure public signup protection

1. In the Cloudflare dashboard, open **Turnstile** and create a widget for your deployed hostname: `doomsday-ticket-watcher.sunvimama.workers.dev`. Choose the managed widget mode.
2. Copy the widget's **site key** and **secret key**. The site key is public; the secret key must stay private.
3. Before deploying, add the site key below `PUBLIC_BASE_URL` in `wrangler.toml`:

```toml
[vars]
PUBLIC_BASE_URL = "https://doomsday-ticket-watcher.sunvimama.workers.dev"
TURNSTILE_SITE_KEY = "paste-your-public-site-key-here"
```

4. Add the Turnstile secret as a Worker secret. Wrangler prompts for the value:

```powershell
npx.cmd wrangler secret put TURNSTILE_SECRET_KEY
```

Signup verifies the email address before activating it. The confirmation link expires after 24 hours. Turnstile is checked server-side; the browser's widget alone is not trusted.

## 4. Prepare Cloudflare and deploy

Create a free account at [Cloudflare](https://dash.cloudflare.com/sign-up). You do not need to buy a domain to deploy the `workers.dev` dashboard.

Open a new PowerShell terminal in the project folder. If Node.js is not installed, install the current LTS release from [nodejs.org](https://nodejs.org/en/download), then restart VS Code/PowerShell.
In Windows PowerShell, use the `.cmd` launchers below; this avoids PowerShell's script execution policy without changing that policy.

```powershell
Set-Location 'E:\doomsday\cloudflare'
node --version
npm.cmd --version
npm.cmd install
npx.cmd wrangler login
npx.cmd wrangler whoami
```

`npx.cmd wrangler login` opens a browser; sign in to Cloudflare and authorize Wrangler. The existing KV namespace is already configured in `wrangler.toml`; do not create a second one.

```powershell
code .\wrangler.toml
```

Add the private values as Worker secrets. Each command prompts for a value; paste it into the prompt, not into source code. Do not share any of these values:

```powershell
npx.cmd wrangler secret put TELEGRAM_BOT_TOKEN
npx.cmd wrangler secret put TELEGRAM_CHAT_ID
```

Add the Apps Script deployment URL and the same random secret as Worker secrets:

```powershell
npx.cmd wrangler secret put EMAIL_WEBHOOK_URL
npx.cmd wrangler secret put EMAIL_WEBHOOK_SECRET
```

For each command, paste the URL or secret when Wrangler prompts. The URL ends in `/exec`; the secret must match the Apps Script `EMAIL_WEBHOOK_SECRET` property.

Generate a random test key locally, then add it as the final secret. You will need this key once to test the dashboard:

```powershell
$bytes = New-Object byte[] 32
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$rng.GetBytes($bytes)
$testSecret = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+','-').Replace('/','_')
$testSecret
$rng.Dispose()
npx.cmd wrangler secret put TEST_SECRET
```

When prompted, paste the generated value. Keep it private; do not commit it. Then remove it from this PowerShell session:

```powershell
Remove-Variable bytes,rng,testSecret
```

Also create a random secret for Telegram's webhook. Keep this PowerShell variable until you finish registering the webhook after deployment:

```powershell
$bytes = New-Object byte[] 32
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$rng.GetBytes($bytes)
$telegramWebhookSecret = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+','-').Replace('/','_')
$telegramWebhookSecret
$rng.Dispose()
npx.cmd wrangler secret put TELEGRAM_WEBHOOK_SECRET
```

Paste the displayed value into Wrangler's prompt. It will be used again to register Telegram's webhook.

Run the tests and deploy:

```powershell
npm.cmd test
npx.cmd wrangler deploy
```

Wrangler prints your deployed `workers.dev` URL. Open it in your browser to see the dashboard.

## 5. Register Telegram and try public signup

Register the bot's webhook using the same secret stored above. Run these commands in the same PowerShell window where `$telegramWebhookSecret` still exists:

```powershell
$token = Read-Host 'Paste the BotFather token locally'
$body = @{
    url = 'https://doomsday-ticket-watcher.sunvimama.workers.dev/api/telegram-webhook'
    secret_token = $telegramWebhookSecret
}
Invoke-RestMethod -Method Post -Uri "https://api.telegram.org/bot$token/setWebhook" -Body $body
Remove-Variable token,body,bytes,rng,telegramWebhookSecret
```

Telegram should return `ok: true`. Then test the public flow from the dashboard:

1. Enter an email address you control and complete the Turnstile check.
2. Open the confirmation email, click its link, then press **Confirm subscription** on the page.
3. To also receive Telegram messages, click **Connect Telegram** and press **Start** in the bot. Email alerts work even if you skip Telegram.
4. Use the unsubscribe link in any alert email to remove that subscriber.

Friends need only use the dashboard signup form and start the bot from their own confirmation link. Do not send them the bot token, webhook secret, Apps Script URL/secret, or test key. The Gmail account's recipient quota applies to all subscriber emails; each signup is capped at one confirmation email per ten minutes.

## 6. Check that it works

The dashboard should show **Monitoring is active** and a recent status snapshot within a couple of minutes. Zero qualifying shows is normal until tickets appear. Enter the test key you created in the dashboard's **Make sure alerts reach you** form and check both the Telegram chat and email inbox for the test message.

`npm.cmd test` also simulates a newly released qualifying show and verifies that the scheduled alert path sends to both channels only once. This test mocks the cinema API and notification services; it does not send real messages or make tickets appear. A live release can only be verified when Star Cineplex's public API lists qualifying tickets.

In another PowerShell terminal, you can watch live Worker logs:

```powershell
npx.cmd wrangler tail
```

The Worker should log a check every minute. Cloudflare also shows recent scheduled invocations under **Workers & Pages → your Worker → Settings → Triggers → Cron Triggers**. The dashboard's test button confirms delivery but does not book tickets.

To run a local schedule check before deployment:

```powershell
npx.cmd wrangler dev
```

Then in another PowerShell window:

```powershell
curl.exe "http://localhost:8787/cdn-cgi/local/scheduled?cron=*+*+*+*+*"
```

This checks API connectivity and filtering. Review the Worker logs in Cloudflare under **Workers & Pages → your Worker → Logs** and **Settings → Triggers → Cron Triggers**. Cloudflare's cron event history may take time to appear after first deployment.

## Known limitations

- The Worker cannot open a browser on your personal computer. It sends official seat-page links in Telegram and email.
- Star Cineplex controls when its public API reflects tickets. There is no public release webhook identified; polling faster than once per minute is not configured and could unnecessarily burden the cinema's API.
- Email delivery depends on your Google account's Apps Script quotas and authorization. The Worker reports delivery errors in its logs.
- Public signup is limited to 50 subscriber records and depends on a configured Turnstile widget and a registered Telegram webhook. Google account sending quotas may be lower than the subscriber limit.
