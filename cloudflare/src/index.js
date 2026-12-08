const MOVIES_URL = "https://api.kichole.com/catalog/api/movies";
const SHOWS_URL = "https://api.kichole.com/inventory/api/shows";
const VENUES_URL = "https://api.kichole.com/catalog/api/venues";
const STAR_CINEPLEX_ORG_ID = "0ab00001-0000-0000-0000-000000000001";
const MOVIE_SLUG = "avengers-doomsday";
const MOVIE_TITLE = "Avengers: Doomsday";
const SCHEDULE_URL = "https://starcineplex.com/showtimes";
const STATE_KEY = "notification-state-v1";
const STATUS_KEY = "latest-run-status-v1";
const SUBSCRIBER_PREFIX = "subscriber:";
const EMAIL_VERIFY_PREFIX = "email-verify:";
const TELEGRAM_LINK_PREFIX = "telegram-link:";
const UNSUBSCRIBE_PREFIX = "unsubscribe:";
const SIGNUP_COOLDOWN_PREFIX = "signup-cooldown:";
const MAX_SUBSCRIBERS = 50;
const TOKEN_TTL_SECONDS = 24 * 60 * 60;

function dhakaDateTime(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Dhaka",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return {
    date: `${values.year}-${values.month}-${values.day}`,
    minutes: Number(values.hour) * 60 + Number(values.minute),
  };
}

function eligibleShows(shows, movieId, now = new Date()) {
  const current = dhakaDateTime(now);
  return shows
    .filter((show) => {
      if (
        typeof show.id !== "string" ||
        show.id.length === 0 ||
        show.movieId !== movieId ||
        show.ownerOrgId !== STAR_CINEPLEX_ORG_ID ||
        show.status !== "Selling" ||
        !Number.isFinite(Number(show.onlineSeats)) ||
        Number(show.onlineSeats) < 1 ||
        typeof show.date !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(show.date) ||
        typeof show.time !== "string" ||
        !/^\d{2}:\d{2}$/.test(show.time)
      ) {
        return false;
      }

      const [year, month, day] = show.date.split("-").map(Number);
      const parsedDate = new Date(Date.UTC(year, month - 1, day));
      if (parsedDate.toISOString().slice(0, 10) !== show.date) return false;

      const [hour, minute] = show.time.split(":").map(Number);
      if (hour > 23 || minute > 59 || hour * 60 + minute < 12 * 60) {
        return false;
      }

      if (show.date < current.date) return false;
      if (show.date === current.date && hour * 60 + minute <= current.minutes) {
        return false;
      }
      return true;
    })
    .sort((a, b) =>
      `${a.date}T${a.time}:${a.venueId}`.localeCompare(
        `${b.date}T${b.time}:${b.venueId}`,
      ),
    );
}

async function getJson(url) {
  const response = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) {
    throw new Error(`Star Cineplex API returned HTTP ${response.status}`);
  }
  return response.json();
}

async function sendTelegramTo(env, chatId, text) {
  if (!env.TELEGRAM_BOT_TOKEN) {
    throw new Error("Missing TELEGRAM_BOT_TOKEN secret");
  }

  const response = await fetch(
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_notification: false,
      }),
      signal: AbortSignal.timeout(20000),
    },
  );
  const result = await response.json();
  if (!response.ok || !result.ok) {
    const reason = typeof result.description === "string"
      ? result.description
      : `HTTP ${response.status}`;
    throw new Error(`Telegram send failed: ${reason}`);
  }
}

async function sendTelegram(env, text, additionalChatIds = []) {
  const chatIds = [...new Set(
    [env.TELEGRAM_CHAT_ID, ...additionalChatIds]
      .filter(Boolean)
      .map(String),
  )];
  if (!env.TELEGRAM_CHAT_ID || chatIds.length === 0) {
    throw new Error("Missing TELEGRAM_CHAT_ID secret");
  }
  const results = await Promise.allSettled(
    chatIds.map((chatId) => sendTelegramTo(env, chatId, text)),
  );
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length > 0) {
    console.error(
      `Telegram delivery failed for ${failures.length} of ${chatIds.length} recipient(s):`,
      failures.map(({ reason }) =>
        reason instanceof Error ? reason.message : String(reason)
      ).join("; "),
    );
  }
  return {
    attempted: chatIds.length,
    failed: failures.length,
    ownerDelivered: results[0]?.status === "fulfilled",
  };
}

async function sendEmail(env, subject, text, recipients) {
  if (!env.EMAIL_WEBHOOK_URL || !env.EMAIL_WEBHOOK_SECRET) {
    throw new Error("Missing EMAIL_WEBHOOK_URL or EMAIL_WEBHOOK_SECRET secret");
  }

  const body = {
    secret: env.EMAIL_WEBHOOK_SECRET,
    subject,
    text,
  };
  if (typeof recipients === "string") {
    body.to = recipients;
  } else if (Array.isArray(recipients)) {
    body.deliveries = recipients;
  }

  const response = await fetch(env.EMAIL_WEBHOOK_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error(`Email relay returned an invalid response (HTTP ${response.status})`);
  }
  if (!response.ok || !result.ok) {
    throw new Error(result.error || `Email relay failed with HTTP ${response.status}`);
  }
}

function makeToken() {
  return crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "").slice(0, 8);
}

async function emailKey(email) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(email),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function getSubscriber(env, key) {
  const value = await env.DOOMSDAY_STATE.get(`${SUBSCRIBER_PREFIX}${key}`);
  return value ? JSON.parse(value) : null;
}

async function listSubscribers(env) {
  const listing = await env.DOOMSDAY_STATE.list({
    prefix: SUBSCRIBER_PREFIX,
    limit: MAX_SUBSCRIBERS + 1,
  });
  if (!listing.list_complete || listing.keys.length > MAX_SUBSCRIBERS) {
    throw new Error(`Subscriber limit of ${MAX_SUBSCRIBERS} exceeded`);
  }
  const subscribers = await Promise.all(
    listing.keys.map(async ({ name }) => {
      const value = await env.DOOMSDAY_STATE.get(name);
      return value ? JSON.parse(value) : null;
    }),
  );
  return subscribers.filter((subscriber) => subscriber?.active);
}

async function validateTurnstile(env, token, remoteIp, hostname) {
  if (!env.TURNSTILE_SECRET_KEY || !env.TURNSTILE_SITE_KEY) {
    throw new Error("Public signup is not configured with Turnstile");
  }
  if (typeof token !== "string" || token.length === 0 || token.length > 2048) {
    return false;
  }

  const body = new URLSearchParams({
    secret: env.TURNSTILE_SECRET_KEY,
    response: token,
  });
  if (remoteIp) body.set("remoteip", remoteIp);

  const response = await fetch(
    "https://challenges.cloudflare.com/turnstile/v0/siteverify",
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(10000),
    },
  );
  if (!response.ok) {
    throw new Error(`Turnstile validation returned HTTP ${response.status}`);
  }
  const result = await response.json();
  return result.success === true && result.hostname === hostname;
}

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'",
      "x-content-type-options": "nosniff",
    },
  });
}

function emailLooksValid(email) {
  return typeof email === "string" &&
    email.length <= 254 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

async function handleSignup(request, env) {
  if (request.method !== "POST") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { allow: "POST" },
    });
  }

  let payload;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ ok: false, error: "Invalid request" }, { status: 400 });
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return Response.json({ ok: false, error: "Invalid request" }, { status: 400 });
  }
  const email = typeof payload.email === "string"
    ? payload.email.trim().toLowerCase()
    : "";
  if (!emailLooksValid(email)) {
    return Response.json({ ok: false, error: "Enter a valid email address." }, { status: 400 });
  }

  const publicUrl = new URL(env.PUBLIC_BASE_URL);
  if (publicUrl.protocol !== "https:") {
    throw new Error("PUBLIC_BASE_URL must use HTTPS");
  }
  const turnstileValid = await validateTurnstile(
    env,
    payload.turnstileToken,
    request.headers.get("cf-connecting-ip"),
    publicUrl.hostname,
  );
  if (!turnstileValid) {
    return Response.json({ ok: false, error: "Please complete the anti-spam check." }, { status: 400 });
  }

  const hash = await emailKey(email);
  const subscriberKey = `${SUBSCRIBER_PREFIX}${hash}`;
  const existing = await getSubscriber(env, hash);
  if (existing?.active) {
    return Response.json({
      ok: true,
      message: "If this address can be subscribed, check your inbox for the next steps.",
    }, { status: 202 });
  }

  const cooldownKey = `${SIGNUP_COOLDOWN_PREFIX}${hash}`;
  if (await env.DOOMSDAY_STATE.get(cooldownKey)) {
    return Response.json({
      ok: true,
      message: "If this address can be subscribed, check your inbox for the next steps.",
    }, { status: 202 });
  }

  const listing = await env.DOOMSDAY_STATE.list({
    prefix: SUBSCRIBER_PREFIX,
    limit: MAX_SUBSCRIBERS + 1,
  });
  if (!listing.list_complete || listing.keys.length >= MAX_SUBSCRIBERS) {
    return Response.json({
      ok: false,
      error: `Subscriptions are currently full (maximum ${MAX_SUBSCRIBERS}).`,
    }, { status: 409 });
  }

  const token = makeToken();
  const verifyKey = `${EMAIL_VERIFY_PREFIX}${token}`;
  await env.DOOMSDAY_STATE.put(
    subscriberKey,
    JSON.stringify({
      email,
      active: false,
      emailVerified: false,
      telegramChatId: null,
      unsubscribeToken: null,
      createdAt: new Date().toISOString(),
    }),
    { expirationTtl: TOKEN_TTL_SECONDS },
  );
  await env.DOOMSDAY_STATE.put(verifyKey, hash, {
    expirationTtl: TOKEN_TTL_SECONDS,
  });
  await env.DOOMSDAY_STATE.put(cooldownKey, "1", {
    expirationTtl: 10 * 60,
  });

  const verificationUrl = `${publicUrl.origin}/api/verify-email?token=${encodeURIComponent(token)}`;
  try {
    await sendEmail(
      env,
      "Confirm Doomsday ticket alerts",
      [
        "Confirm that you want email and Telegram alerts for Star Cineplex Avengers: Doomsday tickets:",
        "",
        verificationUrl,
        "",
        "This link expires in 24 hours. If you did not request this, ignore this email.",
      ].join("\n"),
      email,
    );
  } catch (error) {
    await Promise.all([
      env.DOOMSDAY_STATE.delete(subscriberKey),
      env.DOOMSDAY_STATE.delete(verifyKey),
      env.DOOMSDAY_STATE.delete(cooldownKey),
    ]);
    throw error;
  }

  return Response.json({
    ok: true,
    message: "Check your email for a confirmation link. It expires in 24 hours.",
  }, { status: 202 });
}

async function telegramBotUsername(env) {
  if (!env.TELEGRAM_BOT_TOKEN) {
    throw new Error("Missing TELEGRAM_BOT_TOKEN secret");
  }
  const response = await fetch(
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getMe`,
    { signal: AbortSignal.timeout(10000) },
  );
  const result = await response.json();
  if (!response.ok || !result.ok || !/^[A-Za-z0-9_]{5,32}$/.test(result.result?.username || "")) {
    throw new Error("Could not retrieve the Telegram bot username");
  }
  return result.result.username;
}

async function handleEmailVerification(request, env) {
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { allow: "GET, POST" },
    });
  }
  const token = request.method === "GET"
    ? new URL(request.url).searchParams.get("token")
    : String((await request.formData()).get("token") || "");
  if (!token || !/^[a-f0-9]{40}$/.test(token)) {
    return htmlResponse("<h1>Invalid confirmation link</h1>", 400);
  }

  const verificationKey = `${EMAIL_VERIFY_PREFIX}${token}`;
  const hash = await env.DOOMSDAY_STATE.get(verificationKey);
  if (!hash) {
    return htmlResponse("<h1>This confirmation link is expired or has already been used.</h1>", 410);
  }
  const subscriber = await getSubscriber(env, hash);
  if (!subscriber) {
    return htmlResponse("<h1>This subscription has expired. Please sign up again.</h1>", 410);
  }
  if (request.method === "GET") {
    return htmlResponse(
      `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Confirm subscription</title><body style="font:16px sans-serif;max-width:620px;margin:12vh auto;padding:24px;line-height:1.6"><h1>Confirm your email</h1><p>Press the button to activate ticket alerts for this address.</p><form method="post" action="/api/verify-email"><input type="hidden" name="token" value="${token}"><button type="submit">Confirm subscription</button></form></body></html>`,
    );
  }

  const username = await telegramBotUsername(env);
  const linkToken = makeToken();
  const unsubscribeToken = subscriber.unsubscribeToken || makeToken();
  subscriber.active = true;
  subscriber.emailVerified = true;
  subscriber.unsubscribeToken = unsubscribeToken;
  subscriber.verifiedAt = new Date().toISOString();
  await env.DOOMSDAY_STATE.put(
    `${SUBSCRIBER_PREFIX}${hash}`,
    JSON.stringify(subscriber),
  );
  await env.DOOMSDAY_STATE.put(
    `${TELEGRAM_LINK_PREFIX}${linkToken}`,
    hash,
    { expirationTtl: TOKEN_TTL_SECONDS },
  );
  await env.DOOMSDAY_STATE.put(
    `${UNSUBSCRIBE_PREFIX}${unsubscribeToken}`,
    hash,
  );
  await env.DOOMSDAY_STATE.delete(verificationKey);

  const telegramUrl = `https://t.me/${username}?start=${linkToken}`;
  return htmlResponse(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Email confirmed</title><body style="font:16px sans-serif;max-width:620px;margin:12vh auto;padding:24px;line-height:1.6"><h1>Email confirmed</h1><p>Your email is subscribed. To receive private Telegram alerts too, open the bot and press <strong>Start</strong>.</p><p><a href="${telegramUrl}">Connect Telegram</a></p><p>If you skip Telegram, email alerts will still work.</p></body></html>`,
  );
}

async function handleTelegramWebhook(request, env) {
  if (request.method !== "POST") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { allow: "POST" },
    });
  }
  const expectedSecret = env.TELEGRAM_WEBHOOK_SECRET;
  if (!expectedSecret ||
      request.headers.get("x-telegram-bot-api-secret-token") !== expectedSecret) {
    return new Response("Unauthorized", { status: 401 });
  }

  let update;
  try {
    update = await request.json();
  } catch {
    return new Response("Invalid request", { status: 400 });
  }
  const message = update && update.message;
  if (!message || message.chat?.type !== "private" || !message.chat.id) {
    return Response.json({ ok: true });
  }

  const text = typeof message.text === "string" ? message.text.trim() : "";
  const start = text.match(/^\/start(?:@\w+)?(?:\s+([A-Za-z0-9_-]+))?$/);
  const chatId = String(message.chat.id);
  if (!start?.[1]) {
    await sendTelegramTo(
      env,
      chatId,
      "To subscribe, enter your email on the Doomsday Watch dashboard, confirm it, then use its Connect Telegram link.",
    );
    return Response.json({ ok: true });
  }

  const linkKey = `${TELEGRAM_LINK_PREFIX}${start[1]}`;
  const hash = await env.DOOMSDAY_STATE.get(linkKey);
  const subscriber = hash ? await getSubscriber(env, hash) : null;
  if (!subscriber?.active || !subscriber.emailVerified) {
    await sendTelegramTo(env, chatId, "That connection link is expired. Please confirm your email and try again.");
    return Response.json({ ok: true });
  }

  const subscribers = await listSubscribers(env);
  if (subscribers.some((item) =>
    item.telegramChatId === chatId && item.email !== subscriber.email
  )) {
    await sendTelegramTo(env, chatId, "This Telegram account is already connected to another subscription.");
    return Response.json({ ok: true });
  }

  subscriber.telegramChatId = chatId;
  subscriber.telegramLinkedAt = new Date().toISOString();
  await env.DOOMSDAY_STATE.put(
    `${SUBSCRIBER_PREFIX}${hash}`,
    JSON.stringify(subscriber),
  );
  await env.DOOMSDAY_STATE.delete(linkKey);
  await sendTelegramTo(
    env,
    chatId,
    "Telegram is connected. You’ll receive a message here when qualifying Doomsday tickets appear.",
  );
  return Response.json({ ok: true });
}

async function handleUnsubscribe(request, env) {
  const url = new URL(request.url);
  if (request.method === "GET") {
    const token = url.searchParams.get("token") || "";
    if (!/^[a-f0-9]{40}$/.test(token) ||
        !(await env.DOOMSDAY_STATE.get(`${UNSUBSCRIBE_PREFIX}${token}`))) {
      return htmlResponse("<h1>Invalid unsubscribe link</h1>", 400);
    }
    return htmlResponse(
      `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Unsubscribe</title><body style="font:16px sans-serif;max-width:620px;margin:12vh auto;padding:24px;line-height:1.6"><h1>Stop ticket alerts?</h1><form method="post" action="/api/unsubscribe"><input type="hidden" name="token" value="${token}"><button type="submit">Unsubscribe</button></form></body></html>`,
    );
  }
  if (request.method !== "POST") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { allow: "GET, POST" },
    });
  }

  const form = await request.formData();
  const token = String(form.get("token") || "");
  const hash = /^[a-f0-9]{40}$/.test(token)
    ? await env.DOOMSDAY_STATE.get(`${UNSUBSCRIBE_PREFIX}${token}`)
    : null;
  if (!hash) return htmlResponse("<h1>Invalid unsubscribe link</h1>", 400);

  await Promise.all([
    env.DOOMSDAY_STATE.delete(`${SUBSCRIBER_PREFIX}${hash}`),
    env.DOOMSDAY_STATE.delete(`${UNSUBSCRIBE_PREFIX}${token}`),
  ]);
  return htmlResponse("<h1>You are unsubscribed.</h1><p>You will no longer receive ticket alerts.</p>");
}

function formatShow(show, venueNames) {
  const venue = venueNames.get(show.venueId) || "Star Cineplex";
  const date = new Date(`${show.date}T00:00:00Z`).toLocaleDateString("en-GB", {
    timeZone: "UTC",
    weekday: "short",
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
  const bookingUrl = `https://starcineplex.com/shows/${encodeURIComponent(show.id)}/seats`;
  return `${date} ${show.time} - ${venue} (${show.onlineSeats} online seats)\n${bookingUrl}`;
}

async function readState(env) {
  const value = await env.DOOMSDAY_STATE.get(STATE_KEY);
  if (!value) return { email: [], telegram: [] };

  const state = JSON.parse(value);
  if (
    !state ||
    !Array.isArray(state.email) ||
    !Array.isArray(state.telegram) ||
    !state.email.every((id) => typeof id === "string") ||
    !state.telegram.every((id) => typeof id === "string")
  ) {
    throw new Error("Notification state in KV is invalid; refusing to overwrite it");
  }
  return state;
}

async function saveState(env, state) {
  await env.DOOMSDAY_STATE.put(STATE_KEY, JSON.stringify(state));
}

async function saveRunStatus(env, status) {
  const previous = await env.DOOMSDAY_STATE.get(STATUS_KEY);
  const writeSlot = Math.floor(Date.now() / 300_000);
  if (previous) {
    const previousStatus = JSON.parse(previous);
    if (
      previousStatus.writeSlot === writeSlot &&
      previousStatus.outcome === status.outcome
    ) {
      return;
    }
  }
  await env.DOOMSDAY_STATE.put(
    STATUS_KEY,
    JSON.stringify({ ...status, writeSlot }),
  );
}

async function checkAvailability(env) {
  try {
    const [movies, shows] = await Promise.all([
      getJson(MOVIES_URL),
      getJson(SHOWS_URL),
    ]);
    if (!Array.isArray(movies) || !Array.isArray(shows)) {
      throw new Error("Star Cineplex returned an unexpected catalogue or show response");
    }

    const movie = movies.find(
      (item) =>
        item.slug === MOVIE_SLUG &&
        item.organizerSlug === "star-cineplex" &&
        typeof item.id === "string",
    );
    if (!movie) {
      console.log("Movie is not listed in the Star Cineplex public catalogue yet.");
      const status = {
        outcome: "ok",
        checkedAt: new Date().toISOString(),
        movieListed: false,
        availableCount: 0,
        shows: [],
        message: "Movie is not in the public catalogue yet.",
      };
      await saveRunStatus(env, status);
      return status;
    }

    const available = eligibleShows(shows, movie.id);
    const venues = available.length > 0 ? await getJson(VENUES_URL) : [];
    if (!Array.isArray(venues)) {
      throw new Error("Star Cineplex returned an unexpected venue response");
    }
    const venueNames = new Map(
      venues
        .filter((venue) => venue.ownerOrgId === STAR_CINEPLEX_ORG_ID)
        .map((venue) => [venue.id, venue.name?.en])
        .filter(([, name]) => typeof name === "string"),
    );

    const state = await readState(env);
    const newForTelegram = available.filter((show) => !state.telegram.includes(show.id));
    const newForEmail = available.filter((show) => !state.email.includes(show.id));
    const subscribers = newForTelegram.length > 0 || newForEmail.length > 0
      ? await listSubscribers(env)
      : [];
    const formatMessage = (newShows) => {
      const listedShows = newShows.slice(0, 12);
      return [
        `${MOVIE_TITLE} tickets are on sale at Star Cineplex.`,
        "Shows start at or after 12:00 PM Bangladesh time. Sign in, choose seats, and pay on the official site.",
        "",
        ...listedShows.map((show) => formatShow(show, venueNames)),
        ...(newShows.length > listedShows.length
          ? ["", `${newShows.length - listedShows.length} more new show(s) are on the official schedule.`]
          : []),
        "",
        `Full schedule: ${SCHEDULE_URL}`,
      ].join("\n");
    };

    if (newForTelegram.length > 0) {
      const subscriberChatIds = subscribers
        .map((subscriber) => subscriber.telegramChatId)
        .filter((chatId) => chatId !== null);
      const delivery = await sendTelegram(
        env,
        formatMessage(newForTelegram),
        subscriberChatIds,
      );
      if (delivery.ownerDelivered) {
        state.telegram = [...new Set([...state.telegram, ...newForTelegram.map((show) => show.id)])];
        await saveState(env, state);
      } else {
        console.error("Owner Telegram alert failed; the scheduled check will retry it.");
      }
      console.log(
        `Telegram alert attempted for ${newForTelegram.length} new show(s); ${delivery.failed} recipient delivery failure(s).`,
      );
    }

    if (newForEmail.length > 0) {
      const subject = "[Doomsday tickets live] Star Cineplex showtimes found";
      const message = formatMessage(newForEmail);
      await sendEmail(env, subject, message);
      const emailSubscribers = subscribers.filter(
        (subscriber) => subscriber.emailVerified && subscriber.unsubscribeToken,
      );
      if (emailSubscribers.length > 0) {
        if (!env.PUBLIC_BASE_URL) {
          throw new Error("Missing PUBLIC_BASE_URL variable for subscriber email links");
        }
        await sendEmail(
          env,
          subject,
          "",
          emailSubscribers.map((subscriber) => ({
            to: subscriber.email,
            text: [
              message,
              "",
              `Unsubscribe: ${env.PUBLIC_BASE_URL}/api/unsubscribe?token=${encodeURIComponent(subscriber.unsubscribeToken)}`,
            ].join("\n"),
          })),
        );
      }
      state.email = [...new Set([...state.email, ...newForEmail.map((show) => show.id)])];
      await saveState(env, state);
      console.log(`Email alert sent for ${newForEmail.length} new show(s).`);
    }

    const status = {
      outcome: "ok",
      checkedAt: new Date().toISOString(),
      movieListed: true,
      availableCount: available.length,
      shows: available.slice(0, 12).map((show) => ({
        date: show.date,
        time: show.time,
        venue: venueNames.get(show.venueId) || "Star Cineplex",
        onlineSeats: Number(show.onlineSeats),
        bookingUrl: `https://starcineplex.com/shows/${encodeURIComponent(show.id)}/seats`,
      })),
      message: available.length > 0
        ? "Qualifying tickets are on sale."
        : "Still watching; no qualifying tickets found on the latest check.",
    };
    await saveRunStatus(env, status);
    return status;
  } catch (error) {
    await saveRunStatus(env, {
      outcome: "error",
      checkedAt: new Date().toISOString(),
      movieListed: null,
      availableCount: null,
      shows: [],
      message: "The latest check failed. Review the Worker logs.",
    });
    throw error;
  }
}

async function sendTestAlert(env) {
  const text = [
    "Doomsday watcher test alert.",
    "This confirms the deployed Worker can reach your notification channels.",
    "This is a test only; no tickets were booked.",
  ].join("\n");
  const telegramResult = await sendTelegram(env, text);
  if (telegramResult.failed > 0) {
    throw new Error("Telegram test delivery failed");
  }
  await sendEmail(env, "[Test] Doomsday watcher notifications", text);
  const channels = ["Telegram"];
  channels.push("email");
  return channels;
}

export default {
  async scheduled(_controller, env) {
    await checkAvailability(env);
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/signup-config") {
      if (request.method !== "GET") {
        return new Response("Method not allowed", {
          status: 405,
          headers: { allow: "GET" },
        });
      }
      return Response.json({
        available: Boolean(
          env.TURNSTILE_SITE_KEY &&
          env.TURNSTILE_SECRET_KEY &&
          env.PUBLIC_BASE_URL,
        ),
        siteKey: env.TURNSTILE_SITE_KEY || "",
      }, {
        headers: { "cache-control": "no-store" },
      });
    }
    if (url.pathname === "/api/subscribe") {
      try {
        return await handleSignup(request, env);
      } catch (error) {
        console.error("Subscription signup failed:", error.message);
        return Response.json({
          ok: false,
          error: "Could not start your subscription. Please try again later.",
        }, { status: 502 });
      }
    }
    if (url.pathname === "/api/verify-email") {
      if (request.method !== "GET" && request.method !== "POST") {
        return new Response("Method not allowed", {
          status: 405,
          headers: { allow: "GET, POST" },
        });
      }
      try {
        return await handleEmailVerification(request, env);
      } catch (error) {
        console.error("Email verification failed:", error.message);
        return htmlResponse(
          "<h1>Could not verify your email</h1><p>Please try again shortly. If the problem continues, contact the watcher owner.</p>",
          502,
        );
      }
    }
    if (url.pathname === "/api/telegram-webhook") {
      try {
        return await handleTelegramWebhook(request, env);
      } catch (error) {
        console.error("Telegram webhook failed:", error.message);
        return new Response("Webhook processing failed", { status: 500 });
      }
    }
    if (url.pathname === "/api/unsubscribe") {
      try {
        return await handleUnsubscribe(request, env);
      } catch (error) {
        console.error("Unsubscribe failed:", error.message);
        return htmlResponse(
          "<h1>Could not unsubscribe</h1><p>Please try again shortly.</p>",
          500,
        );
      }
    }
    if (url.pathname === "/api/status") {
      if (request.method !== "GET") {
        return new Response("Method not allowed", {
          status: 405,
          headers: { allow: "GET" },
        });
      }

      const value = await env.DOOMSDAY_STATE.get(STATUS_KEY);
      return new Response(value || JSON.stringify({
        outcome: "starting",
        checkedAt: null,
        movieListed: null,
        availableCount: null,
        shows: [],
        message: "Waiting for the first scheduled check.",
      }), {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }
    if (url.pathname !== "/test-alert") {
      return env.ASSETS.fetch(request);
    }
    if (request.method !== "POST") {
      return new Response("Method not allowed", {
        status: 405,
        headers: { allow: "POST" },
      });
    }

    const expected = env.TEST_SECRET;
    const provided = request.headers.get("authorization");
    if (!expected || provided !== `Bearer ${expected}`) {
      return new Response("Unauthorized", { status: 401 });
    }

    try {
      const channels = await sendTestAlert(env);
      return Response.json({
        ok: true,
        channels,
        message: `Test alert sent via ${channels.join(" and ")}`,
      });
    } catch (error) {
      console.error("Test notification failed:", error.message);
      return Response.json({ ok: false, error: "Notification delivery failed" }, { status: 502 });
    }
  },
};

export {
  checkAvailability,
  dhakaDateTime,
  eligibleShows,
  formatShow,
};
