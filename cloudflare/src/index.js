const MOVIES_URL = "https://api.kichole.com/catalog/api/movies";
const SHOWS_URL = "https://api.kichole.com/inventory/api/shows";
const VENUES_URL = "https://api.kichole.com/catalog/api/venues";
const STAR_CINEPLEX_ORG_ID = "0ab00001-0000-0000-0000-000000000001";
const MOVIE_SLUG = "avengers-doomsday";
const MOVIE_TITLE = "Avengers: Doomsday";
const SCHEDULE_URL = "https://starcineplex.com/showtimes";
const AVAILABILITY_URL = "https://api.kichole.com/inventory/api/shows";
const STATE_KEY = "notification-state-v1";
const OWNER_PREFS_KEY = "owner-prefs-v1";
const OWNER_HASH = "owner";
const SUBSCRIBER_ANNOUNCED_KEY = "subscriber-announced-v1";
const STATUS_KEY = "latest-run-status-v1";
const SUBSCRIBER_PREFIX = "subscriber:";
const EMAIL_VERIFY_PREFIX = "email-verify:";
const TELEGRAM_LINK_PREFIX = "telegram-link:";
const UNSUBSCRIBE_PREFIX = "unsubscribe:";
const SIGNUP_COOLDOWN_PREFIX = "signup-cooldown:";
const MAX_SUBSCRIBERS = 50;
const TOKEN_TTL_SECONDS = 24 * 60 * 60;
const MAX_WATCHED_MOVIES = 30;
const MAX_SEATS = 10;
const DEFAULT_SEATS = 2;
const MAX_SEAT_LOOKUPS_PER_RUN = 8;
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,119}$/;
const TOKEN_PATTERN = /^[a-f0-9]{40}$/;

function movieTitle(movie) {
  if (!movie) return "Unknown movie";
  if (typeof movie.title === "string") return movie.title;
  return movie.title?.en || movie.title?.bn || movie.slug || "Unknown movie";
}

// Only pass through posters on Star Cineplex's own CDN (allowed by the page CSP).
function posterUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "cdn.kichole.com" ? url.toString() : null;
  } catch {
    return null;
  }
}

// Star Cineplex movies a person can choose to be alerted about: everything
// currently marked "now showing" or "coming soon" that is not archived.
function watchableMovies(movies) {
  if (!Array.isArray(movies)) return [];
  return movies
    .filter((movie) =>
      movie &&
      movie.organizerSlug === "star-cineplex" &&
      typeof movie.id === "string" &&
      typeof movie.slug === "string" &&
      SLUG_PATTERN.test(movie.slug) &&
      !movie.manuallyArchivedAtUtc &&
      (movie.approvalStatus === undefined || movie.approvalStatus === "Approved") &&
      (movie.isNowShowing === true || movie.isUpcoming === true)
    )
    .map((movie) => ({
      slug: movie.slug,
      title: movieTitle(movie),
      status: movie.isNowShowing === true ? "now-showing" : "coming-soon",
      releaseDate: typeof movie.localReleaseDate === "string"
        ? movie.localReleaseDate
        : typeof movie.releaseDate === "string" ? movie.releaseDate : null,
      posterUrl: posterUrl(movie.posterUrl),
      genres: Array.isArray(movie.genres)
        ? movie.genres.filter((genre) => typeof genre === "string" && genre.length <= 30).slice(0, 3)
        : [],
      durationMinutes: Number.isInteger(movie.duration) && movie.duration > 0 ? movie.duration : null,
      certificate: typeof movie.certificate === "string" && movie.certificate.length <= 8
        ? movie.certificate
        : null,
      formats: Array.isArray(movie.formats)
        ? movie.formats.filter((format) => typeof format === "string" && format.length <= 10).slice(0, 4)
        : [],
    }))
    .sort((a, b) => a.title.localeCompare(b.title));
}

async function fetchCatalog() {
  const movies = await getJson(MOVIES_URL);
  if (!Array.isArray(movies)) {
    throw new Error("Star Cineplex returned an unexpected catalogue response");
  }
  return movies;
}

function normalizeSeatCount(value) {
  const seats = Number(value);
  return Number.isInteger(seats) && seats >= 1 && seats <= MAX_SEATS
    ? seats
    : DEFAULT_SEATS;
}

// Older subscriber records predate movie choice and alert preferences.
function subscriberPrefs(subscriber) {
  return {
    movies: Array.isArray(subscriber.movies)
      ? subscriber.movies.filter((slug) => typeof slug === "string")
      : [MOVIE_SLUG],
    emailAlerts: subscriber.emailAlerts !== false,
    telegramAlerts: subscriber.telegramAlerts !== false,
    seats: normalizeSeatCount(subscriber.seats ?? DEFAULT_SEATS),
  };
}

// Returns a validated, de-duplicated list of slugs, or null when invalid.
function parseMovieSelection(value, allowedSlugs) {
  if (!Array.isArray(value) || value.length > MAX_WATCHED_MOVIES) return null;
  const slugs = [...new Set(value)];
  if (!slugs.every((slug) => typeof slug === "string" && allowedSlugs.has(slug))) {
    return null;
  }
  return slugs;
}

function seatRowOrder(seats) {
  const rows = [];
  for (const seat of seats) {
    if (!rows.includes(seat.row)) rows.push(seat.row);
  }
  return rows;
}

// Picks `count` available seats closest to the middle of the hall, preferring
// seats side by side in one row. Falls back to the best individual seats.
function bestSeats(seats, count) {
  if (!Array.isArray(seats) || count < 1) return null;
  const valid = seats.filter((seat) =>
    seat &&
    typeof seat.row === "string" &&
    typeof seat.label === "string" &&
    Number.isFinite(Number(seat.column))
  );
  if (valid.length === 0) return null;

  const rows = seatRowOrder(valid);
  const columns = valid.map((seat) => Number(seat.column));
  const minColumn = Math.min(...columns);
  const maxColumn = Math.max(...columns);
  const centerColumn = (minColumn + maxColumn) / 2;
  const columnSpan = Math.max(1, (maxColumn - minColumn) / 2);
  const middleRow = (rows.length - 1) / 2;
  const rowSpan = Math.max(1, middleRow);

  const available = valid.filter((seat) =>
    seat.status === "Available" && !seat.onlineLocked && !seat.onlineHold
  );
  if (available.length < count) return null;

  const rowDistance = (row) => Math.abs(rows.indexOf(row) - middleRow) / rowSpan;
  const columnDistance = (column) => Math.abs(column - centerColumn) / columnSpan;

  let best = null;
  for (const row of rows) {
    const rowSeats = available
      .filter((seat) => seat.row === row)
      .sort((a, b) => Number(a.column) - Number(b.column));
    // Split the row into runs of adjacent seats; aisles break a run.
    const runs = [];
    for (const seat of rowSeats) {
      const run = runs.at(-1);
      const previous = run?.at(-1);
      const width = Number(previous?.width) || 1;
      if (previous && Number(seat.column) === Number(previous.column) + width) {
        run.push(seat);
      } else {
        runs.push([seat]);
      }
    }
    for (const run of runs) {
      for (let start = 0; start + count <= run.length; start += 1) {
        const block = run.slice(start, start + count);
        const blockCenter = (Number(block[0].column) + Number(block.at(-1).column)) / 2;
        const score = rowDistance(row) + columnDistance(blockCenter);
        if (!best || score < best.score) {
          best = { score, seats: block, together: true };
        }
      }
    }
  }

  if (!best) {
    const scored = available
      .map((seat) => ({
        seat,
        score: rowDistance(seat.row) + columnDistance(Number(seat.column)),
      }))
      .sort((a, b) => a.score - b.score)
      .slice(0, count)
      .map(({ seat }) => seat);
    best = { seats: scored, together: false };
  }

  const categories = [...new Set(best.seats.map((seat) => seat.category).filter(Boolean))];
  return {
    labels: best.seats.map((seat) => seat.label),
    together: best.together,
    category: categories.join(", "),
  };
}

function describeSeats(suggestion, count) {
  if (!suggestion) return `Suggested seats: fewer than ${count} seats free online.`;
  const where = suggestion.together ? "together, near the middle" : "best available, not side by side";
  const category = suggestion.category ? `, ${suggestion.category}` : "";
  return `Suggested seats (${where}${category}): ${suggestion.labels.join(", ")}`;
}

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

  let movies = [MOVIE_SLUG];
  if (payload.movies !== undefined) {
    const allowed = new Set(watchableMovies(await fetchCatalog()).map(({ slug }) => slug));
    movies = parseMovieSelection(payload.movies, allowed);
    if (!movies || movies.length === 0) {
      return Response.json({ ok: false, error: "Choose at least one movie to watch." }, { status: 400 });
    }
  }
  const seats = normalizeSeatCount(payload.seats ?? DEFAULT_SEATS);

  const hash = await emailKey(email);
  const subscriberKey = `${SUBSCRIBER_PREFIX}${hash}`;
  const genericReply = Response.json({
    ok: true,
    message: "If this address can be subscribed, check your inbox for the next steps.",
  }, { status: 202 });

  const cooldownKey = `${SIGNUP_COOLDOWN_PREFIX}${hash}`;
  if (await env.DOOMSDAY_STATE.get(cooldownKey)) return genericReply;

  const existing = email === ownerEmail(env)
    ? await ensureOwnerToken(env)
    : await getSubscriber(env, hash);
  if (existing?.active) {
    // Already subscribed: email a link to change movies or stop alerts.
    await sendManageLinkEmail(env, existing, publicUrl.origin);
    await env.DOOMSDAY_STATE.put(cooldownKey, "1", { expirationTtl: 10 * 60 });
    return genericReply;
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
      movies,
      seats,
      emailAlerts: true,
      telegramAlerts: true,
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
      "Confirm Star Cineplex ticket alerts",
      [
        "Confirm that you want email and Telegram alerts when Star Cineplex adds showtimes for the movies you chose:",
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

function manageUrl(origin, token) {
  return `${origin}/manage#token=${encodeURIComponent(token)}`;
}

async function sendManageLinkEmail(env, subscriber, origin) {
  if (!subscriber.unsubscribeToken) return;
  await sendEmail(
    env,
    "Manage your Star Cineplex ticket alerts",
    [
      "Use this private link to change the movies you watch, stop email or Telegram alerts, or unsubscribe completely:",
      "",
      manageUrl(origin, subscriber.unsubscribeToken),
      "",
      "Keep this link to yourself: anyone with it can change your alerts. If you did not ask for it, you can ignore this email.",
    ].join("\n"),
    subscriber.owner ? ownerEmail(env) : subscriber.email,
  );
}

async function handleManageLinkRequest(request, env) {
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
  const email = typeof payload?.email === "string"
    ? payload.email.trim().toLowerCase()
    : "";
  if (!emailLooksValid(email)) {
    return Response.json({ ok: false, error: "Enter a valid email address." }, { status: 400 });
  }
  const publicUrl = new URL(env.PUBLIC_BASE_URL);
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
  const cooldownKey = `${SIGNUP_COOLDOWN_PREFIX}${hash}`;
  if (!(await env.DOOMSDAY_STATE.get(cooldownKey))) {
    const subscriber = email === ownerEmail(env)
      ? await ensureOwnerToken(env)
      : await getSubscriber(env, hash);
    if (subscriber?.active) {
      await sendManageLinkEmail(env, subscriber, publicUrl.origin);
    } else {
      // Tell the inbox owner (not the requester) that there is nothing to manage.
      await sendEmail(
        env,
        "No Star Cineplex ticket alerts for this address",
        [
          "Someone asked for a link to manage ticket alerts for this email address, but it has no active subscription.",
          "",
          `To start alerts, choose your movies and subscribe here: ${publicUrl.origin}/`,
          "",
          "If you already receive Avengers: Doomsday alerts as the watcher owner, those come from the owner settings in Cloudflare and Google Apps Script, not from a subscription.",
          "If you did not ask for this, you can ignore this email.",
        ].join("\n"),
        email,
      );
    }
    await env.DOOMSDAY_STATE.put(cooldownKey, "1", { expirationTtl: 10 * 60 });
  }
  return Response.json({
    ok: true,
    message: "Check your inbox. If this address is subscribed, the email has a private link to manage or stop alerts. Requests are limited to one every 10 minutes.",
  }, { status: 202 });
}

// The owner (TELEGRAM_CHAT_ID + the relay's EMAIL_TO inbox) is not a KV
// subscriber, but gets the same settings, stored under OWNER_PREFS_KEY.
function ownerEmail(env) {
  return typeof env.OWNER_EMAIL === "string" ? env.OWNER_EMAIL.trim().toLowerCase() : "";
}

async function getOwnerRecord(env) {
  const value = await env.DOOMSDAY_STATE.get(OWNER_PREFS_KEY);
  const stored = value ? JSON.parse(value) : {};
  return {
    ...stored,
    owner: true,
    active: true,
    emailVerified: true,
    email: ownerEmail(env) || "the owner inbox (EMAIL_TO)",
    telegramChatId: env.TELEGRAM_CHAT_ID ? String(env.TELEGRAM_CHAT_ID) : null,
    unsubscribeToken: typeof stored.unsubscribeToken === "string" ? stored.unsubscribeToken : null,
  };
}

async function saveOwnerRecord(env, record) {
  const { movies, emailAlerts, telegramAlerts, seats, unsubscribeToken } = record;
  await env.DOOMSDAY_STATE.put(OWNER_PREFS_KEY, JSON.stringify({
    movies, emailAlerts, telegramAlerts, seats, unsubscribeToken,
  }));
}

async function ensureOwnerToken(env) {
  const owner = await getOwnerRecord(env);
  if (!owner.unsubscribeToken) {
    owner.unsubscribeToken = makeToken();
    await saveOwnerRecord(env, owner);
    await env.DOOMSDAY_STATE.put(`${UNSUBSCRIBE_PREFIX}${owner.unsubscribeToken}`, OWNER_HASH);
  }
  return owner;
}

async function subscriberForToken(env, token) {
  if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) return null;
  const hash = await env.DOOMSDAY_STATE.get(`${UNSUBSCRIBE_PREFIX}${token}`);
  if (!hash) return null;
  if (hash === OWNER_HASH) {
    const owner = await getOwnerRecord(env);
    return owner.unsubscribeToken === token ? { hash, subscriber: owner } : null;
  }
  const subscriber = await getSubscriber(env, hash);
  return subscriber?.active ? { hash, subscriber } : null;
}

async function saveManaged(env, hash, subscriber) {
  if (subscriber.owner) {
    await saveOwnerRecord(env, subscriber);
  } else {
    await env.DOOMSDAY_STATE.put(`${SUBSCRIBER_PREFIX}${hash}`, JSON.stringify(subscriber));
  }
}

async function createTelegramLink(env, hash) {
  const username = await telegramBotUsername(env);
  const linkToken = makeToken();
  await env.DOOMSDAY_STATE.put(
    `${TELEGRAM_LINK_PREFIX}${linkToken}`,
    hash,
    { expirationTtl: TOKEN_TTL_SECONDS },
  );
  return `https://t.me/${username}?start=${linkToken}`;
}

function managedView(subscriber) {
  const prefs = subscriberPrefs(subscriber);
  return {
    email: subscriber.email,
    movies: prefs.movies,
    seats: prefs.seats,
    emailAlerts: prefs.emailAlerts,
    telegramAlerts: prefs.telegramAlerts,
    telegramConnected: Boolean(subscriber.telegramChatId),
    owner: Boolean(subscriber.owner),
  };
}

// The manage page posts every action with the private token in the body so the
// token stays out of URLs and logs.
async function handleManage(request, env) {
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
  const found = await subscriberForToken(env, payload?.token);
  if (!found) {
    return Response.json({
      ok: false,
      error: "This manage link is invalid or the subscription was removed.",
    }, { status: 404 });
  }
  const { hash, subscriber } = found;
  const subscriberKey = `${SUBSCRIBER_PREFIX}${hash}`;
  const isOwner = Boolean(subscriber.owner);

  switch (payload.action) {
    case "get":
      return Response.json({ ok: true, subscriber: managedView(subscriber) });

    case "save": {
      const current = subscriberPrefs(subscriber);
      const allowed = new Set([
        ...watchableMovies(await fetchCatalog()).map(({ slug }) => slug),
        ...current.movies,
      ]);
      const movies = parseMovieSelection(payload.movies, allowed);
      if (!movies) {
        return Response.json({ ok: false, error: "That movie list is not valid." }, { status: 400 });
      }
      if (typeof payload.emailAlerts !== "boolean" || typeof payload.telegramAlerts !== "boolean") {
        return Response.json({ ok: false, error: "Invalid alert settings." }, { status: 400 });
      }
      subscriber.movies = movies;
      subscriber.emailAlerts = payload.emailAlerts;
      subscriber.telegramAlerts = payload.telegramAlerts;
      subscriber.seats = normalizeSeatCount(payload.seats);
      subscriber.updatedAt = new Date().toISOString();
      await saveManaged(env, hash, subscriber);
      return Response.json({
        ok: true,
        message: "Your alert settings are saved.",
        subscriber: managedView(subscriber),
      });
    }

    case "telegram-link":
      if (isOwner) {
        return Response.json({
          ok: false,
          error: "The owner Telegram chat is set in Cloudflare (TELEGRAM_CHAT_ID). Use the Telegram alerts switch instead.",
        }, { status: 400 });
      }
      return Response.json({ ok: true, url: await createTelegramLink(env, hash) });

    case "telegram-disconnect":
      if (isOwner) {
        subscriber.telegramAlerts = false;
      } else {
        subscriber.telegramChatId = null;
      }
      await saveManaged(env, hash, subscriber);
      return Response.json({
        ok: true,
        message: isOwner ? "Owner Telegram alerts are turned off." : "Telegram is disconnected.",
        subscriber: managedView(subscriber),
      });

    case "unsubscribe":
      if (isOwner) {
        // The owner cannot be deleted; switch every alert off instead.
        subscriber.emailAlerts = false;
        subscriber.telegramAlerts = false;
        await saveManaged(env, hash, subscriber);
        return Response.json({
          ok: true,
          message: "All owner alerts are stopped. Turn them back on here at any time.",
          subscriber: managedView(subscriber),
        });
      }
      await Promise.all([
        env.DOOMSDAY_STATE.delete(subscriberKey),
        env.DOOMSDAY_STATE.delete(`${UNSUBSCRIBE_PREFIX}${payload.token}`),
      ]);
      return Response.json({
        ok: true,
        message: "You are unsubscribed. You will not receive any more alerts.",
      });

    default:
      return Response.json({ ok: false, error: "Unknown action" }, { status: 400 });
  }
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

  const telegramUrl = await createTelegramLink(env, hash);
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
    `${UNSUBSCRIBE_PREFIX}${unsubscribeToken}`,
    hash,
  );
  await env.DOOMSDAY_STATE.delete(verificationKey);

  const origin = new URL(env.PUBLIC_BASE_URL).origin;
  return htmlResponse(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="referrer" content="no-referrer"><title>Email confirmed</title><body style="font:16px sans-serif;max-width:620px;margin:12vh auto;padding:24px;line-height:1.6"><h1>Email confirmed</h1><p>Your email is subscribed. To receive private Telegram alerts too, open the bot and press <strong>Start</strong>.</p><p><a href="${telegramUrl}">Connect Telegram</a></p><p>If you skip Telegram, email alerts will still work.</p><p><a href="${manageUrl(origin, unsubscribeToken)}">Manage your movies or stop alerts</a>. Every alert email has this link too.</p></body></html>`,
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
  const command = text.match(/^\/(stop|manage|movies|help)(?:@\w+)?$/i)?.[1]?.toLowerCase();
  const chatId = String(message.chat.id);
  if (command) {
    await handleTelegramCommand(env, chatId, command);
    return Response.json({ ok: true });
  }
  if (!start?.[1]) {
    await sendTelegramTo(env, chatId, TELEGRAM_HELP);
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
    "Telegram is connected. You’ll get a message here when Star Cineplex adds showtimes for your movies. Send /stop at any time to stop Telegram messages.",
  );
  return Response.json({ ok: true });
}

const TELEGRAM_HELP = [
  "To subscribe, enter your email on the Doomsday Watch dashboard, confirm it, then use its Connect Telegram link.",
  "",
  "Commands for connected subscribers:",
  "/movies – list the movies you are watching",
  "/manage – get your private link to change movies or stop alerts",
  "/stop – stop Telegram messages (email alerts are not changed)",
].join("\n");

async function handleTelegramCommand(env, chatId, command) {
  if (command === "help") {
    await sendTelegramTo(env, chatId, TELEGRAM_HELP);
    return;
  }
  const isOwnerChat = Boolean(env.TELEGRAM_CHAT_ID) && String(env.TELEGRAM_CHAT_ID) === chatId;
  const subscriber = isOwnerChat
    ? await ensureOwnerToken(env)
    : (await listSubscribers(env)).find((item) => item.telegramChatId === chatId);
  if (!subscriber) {
    await sendTelegramTo(env, chatId, "This Telegram account is not connected to a subscription.");
    return;
  }

  if (command === "stop" && subscriber.owner) {
    subscriber.telegramAlerts = false;
    await saveOwnerRecord(env, subscriber);
    await sendTelegramTo(
      env,
      chatId,
      "Owner Telegram alerts are stopped. Send /manage for your private link to stop email alerts too, change movies, or turn Telegram back on.",
    );
    return;
  }
  const hash = await emailKey(subscriber.email);
  const subscriberKey = `${SUBSCRIBER_PREFIX}${hash}`;

  if (command === "stop") {
    subscriber.telegramChatId = null;
    await env.DOOMSDAY_STATE.put(subscriberKey, JSON.stringify(subscriber));
    const emailOn = subscriberPrefs(subscriber).emailAlerts;
    await sendTelegramTo(
      env,
      chatId,
      `Telegram alerts are stopped and this chat is disconnected. ${emailOn
        ? "Email alerts are still on; use the manage link in any alert email to stop them or unsubscribe."
        : "Email alerts were already off."}`,
    );
    return;
  }
  if (command === "manage") {
    const origin = new URL(env.PUBLIC_BASE_URL).origin;
    await sendTelegramTo(
      env,
      chatId,
      `Your private link to change movies, stop alerts, or unsubscribe (do not share it):\n${manageUrl(origin, subscriber.unsubscribeToken)}`,
    );
    return;
  }
  // movies
  const prefs = subscriberPrefs(subscriber);
  let titles = new Map();
  try {
    titles = new Map((await fetchCatalog()).map((movie) => [movie.slug, movieTitle(movie)]));
  } catch {
    // Fall back to slugs if the catalogue is unreachable.
  }
  await sendTelegramTo(
    env,
    chatId,
    prefs.movies.length > 0
      ? `You are watching:\n${prefs.movies.map((slug) => `• ${titles.get(slug) || slug}`).join("\n")}\n\nUse /manage to change this.`
      : "You are not watching any movies. Use /manage to choose some.",
  );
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

async function readAnnounced(env) {
  const value = await env.DOOMSDAY_STATE.get(SUBSCRIBER_ANNOUNCED_KEY);
  if (!value) return null;
  const announced = JSON.parse(value);
  if (
    !announced ||
    !Array.isArray(announced.email) ||
    !Array.isArray(announced.telegram)
  ) {
    throw new Error("Subscriber announcement state in KV is invalid; refusing to overwrite it");
  }
  return announced;
}

async function fetchSeatAvailability(showId) {
  const data = await getJson(`${AVAILABILITY_URL}/${encodeURIComponent(showId)}/availability`);
  return Array.isArray(data?.seats) ? data.seats : null;
}

// Builds one subscriber's alert: new shows grouped by movie, with suggested
// seats for the first few shows of each movie.
async function formatSubscriberAlert(shows, seats, movieById, venueNames, seatLookup) {
  const byMovie = new Map();
  for (const show of shows) {
    if (!byMovie.has(show.movieId)) byMovie.set(show.movieId, []);
    byMovie.get(show.movieId).push(show);
  }
  const lines = ["New Star Cineplex showtimes for movies you are watching:"];
  for (const [movieId, movieShows] of byMovie) {
    lines.push("", `🎬 ${movieTitle(movieById.get(movieId))}`);
    const listed = movieShows.slice(0, 6);
    for (const [index, show] of listed.entries()) {
      lines.push(formatShow(show, venueNames));
      if (index < 3) {
        const suggestion = await seatLookup(show, seats);
        if (suggestion !== undefined) lines.push(describeSeats(suggestion, seats));
      }
    }
    if (movieShows.length > listed.length) {
      lines.push(`…and ${movieShows.length - listed.length} more new show(s) for this movie.`);
    }
  }
  lines.push(
    "",
    "Suggested seats are not reserved. Open the seat page, sign in, pick them (or the next best), and pay on Star Cineplex.",
    `Full schedule: ${SCHEDULE_URL}`,
  );
  return lines.join("\n");
}

function makeSeatLookup() {
  const availabilityCache = new Map();
  let lookups = 0;
  return async (show, count) => {
    if (!availabilityCache.has(show.id)) {
      if (lookups >= MAX_SEAT_LOOKUPS_PER_RUN) return undefined;
      lookups += 1;
      availabilityCache.set(
        show.id,
        await fetchSeatAvailability(show.id).catch((error) => {
          console.error(`Seat availability lookup failed for ${show.id}:`, error.message);
          return null;
        }),
      );
    }
    const seats = availabilityCache.get(show.id);
    return seats ? bestSeats(seats, count) : undefined;
  };
}

async function notifySubscribers(env, { newForTelegram, newForEmail, movieById, venueNames, seatLookup }) {
  const subscribers = await listSubscribers(env);
  const watching = (prefs, shows) => shows.filter((show) => {
    const slug = movieById.get(show.movieId)?.slug;
    return slug && prefs.movies.includes(slug);
  });

  let telegramFailures = 0;
  for (const subscriber of subscribers) {
    const prefs = subscriberPrefs(subscriber);
    if (!subscriber.telegramChatId || !prefs.telegramAlerts) continue;
    const matches = watching(prefs, newForTelegram);
    if (matches.length === 0) continue;
    const text = await formatSubscriberAlert(matches, prefs.seats, movieById, venueNames, seatLookup);
    try {
      await sendTelegramTo(env, subscriber.telegramChatId, text.slice(0, 4000));
    } catch (error) {
      telegramFailures += 1;
      console.error("Subscriber Telegram delivery failed:", error.message);
    }
  }

  const deliveries = [];
  for (const subscriber of subscribers) {
    const prefs = subscriberPrefs(subscriber);
    if (!subscriber.emailVerified || !subscriber.unsubscribeToken || !prefs.emailAlerts) continue;
    const matches = watching(prefs, newForEmail);
    if (matches.length === 0) continue;
    const text = await formatSubscriberAlert(matches, prefs.seats, movieById, venueNames, seatLookup);
    const origin = new URL(env.PUBLIC_BASE_URL).origin;
    deliveries.push({
      to: subscriber.email,
      text: [
        text,
        "",
        `Change movies, stop email or Telegram alerts: ${manageUrl(origin, subscriber.unsubscribeToken)}`,
        `Unsubscribe from everything: ${origin}/api/unsubscribe?token=${encodeURIComponent(subscriber.unsubscribeToken)}`,
      ].join("\n"),
    });
  }

  let emailDelivered = true;
  if (deliveries.length > 0) {
    try {
      await sendEmail(env, "[Tickets live] New Star Cineplex showtimes", "", deliveries);
    } catch (error) {
      // Leave these shows pending for email so the next check retries them.
      emailDelivered = false;
      console.error("Subscriber email delivery failed:", error.message);
    }
  }
  return { telegramFailures, emailDelivered, emailCount: deliveries.length };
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

    const starMovies = movies.filter((item) =>
      item &&
      item.organizerSlug === "star-cineplex" &&
      typeof item.id === "string" &&
      typeof item.slug === "string"
    );
    const movieById = new Map(starMovies.map((item) => [item.id, item]));
    const showsByMovie = new Map();
    for (const show of shows) {
      if (!movieById.has(show?.movieId)) continue;
      if (!showsByMovie.has(show.movieId)) showsByMovie.set(show.movieId, []);
      showsByMovie.get(show.movieId).push(show);
    }
    const allEligible = [...showsByMovie]
      .flatMap(([movieId, movieShows]) => eligibleShows(movieShows, movieId));

    let venueNamesPromise;
    const loadVenueNames = () => {
      venueNamesPromise ??= getJson(VENUES_URL).then((venues) => {
        if (!Array.isArray(venues)) {
          throw new Error("Star Cineplex returned an unexpected venue response");
        }
        return new Map(
          venues
            .filter((venue) => venue.ownerOrgId === STAR_CINEPLEX_ORG_ID)
            .map((venue) => [venue.id, venue.name?.en])
            .filter(([, name]) => typeof name === "string"),
        );
      });
      return venueNamesPromise;
    };

    const seatLookup = makeSeatLookup();
    const slugOf = (show) => movieById.get(show.movieId)?.slug;

    // The dashboard tracks Avengers: Doomsday.
    const movie = starMovies.find((item) => item.slug === MOVIE_SLUG);
    const available = movie ? eligibleShows(showsByMovie.get(movie.id) || [], movie.id) : [];
    const venueNames = available.length > 0 ? await loadVenueNames() : new Map();
    if (!movie) console.log("Movie is not listed in the Star Cineplex public catalogue yet.");

    // Owner alerts go to TELEGRAM_CHAT_ID and the relay's EMAIL_TO inbox, for
    // the owner's chosen movies (Avengers: Doomsday unless changed).
    const state = await readState(env);
    const ownerKnownBefore = new Set(state.telegram);
    const owner = await getOwnerRecord(env);
    const ownerPrefs = subscriberPrefs(owner);
    const ownerShows = allEligible.filter((show) => ownerPrefs.movies.includes(slugOf(show)));
    const ownerNewTelegram = ownerShows.filter((show) => !state.telegram.includes(show.id));
    const ownerNewEmail = ownerShows.filter((show) => !state.email.includes(show.id));
    const listedIds = new Set(shows.map((show) => show?.id));
    const saveOwnerState = () => saveState(env, {
      telegram: state.telegram.filter((id) => listedIds.has(id)),
      email: state.email.filter((id) => listedIds.has(id)),
    });

    if (ownerNewTelegram.length > 0) {
      let delivered = true;
      if (ownerPrefs.telegramAlerts) {
        const text = await formatSubscriberAlert(
          ownerNewTelegram, ownerPrefs.seats, movieById, await loadVenueNames(), seatLookup,
        );
        delivered = (await sendTelegram(env, text.slice(0, 4000))).ownerDelivered;
      }
      // While paused, shows still count as seen so resuming does not flood.
      if (delivered) {
        state.telegram = [...new Set([...state.telegram, ...ownerNewTelegram.map((show) => show.id)])];
        await saveOwnerState();
      } else {
        console.error("Owner Telegram alert failed; the scheduled check will retry it.");
      }
      console.log(`Owner Telegram: ${ownerNewTelegram.length} new show(s)${ownerPrefs.telegramAlerts ? "" : " (paused)"}.`);
    }

    if (ownerNewEmail.length > 0) {
      if (ownerPrefs.emailAlerts) {
        const text = await formatSubscriberAlert(
          ownerNewEmail, ownerPrefs.seats, movieById, await loadVenueNames(), seatLookup,
        );
        let footer = [];
        if (env.PUBLIC_BASE_URL) {
          const withToken = await ensureOwnerToken(env);
          footer = ["", `Change movies or stop these alerts: ${manageUrl(new URL(env.PUBLIC_BASE_URL).origin, withToken.unsubscribeToken)}`];
        }
        await sendEmail(env, "[Tickets live] New Star Cineplex showtimes", [text, ...footer].join("\n"));
      }
      state.email = [...new Set([...state.email, ...ownerNewEmail.map((show) => show.id)])];
      await saveOwnerState();
      console.log(`Owner email: ${ownerNewEmail.length} new show(s)${ownerPrefs.emailAlerts ? "" : " (paused)"}.`);
    }

    // Subscriber alerts: every movie any subscriber chose.
    let announced = await readAnnounced(env);
    let announcedChanged = false;
    if (!announced) {
      // First run after this feature shipped: treat shows already on sale as
      // known, except Doomsday shows the owner has not been alerted about yet,
      // so existing subscribers are not flooded with old showtimes.
      const ownerKnown = ownerKnownBefore;
      const seed = allEligible
        .filter((show) => !movie || show.movieId !== movie.id || ownerKnown.has(show.id))
        .map((show) => show.id);
      announced = { telegram: seed, email: [...seed] };
      announcedChanged = true;
    }
    const knownTelegram = new Set(announced.telegram);
    const knownEmail = new Set(announced.email);
    const newForTelegram = allEligible.filter((show) => !knownTelegram.has(show.id));
    const newForEmail = allEligible.filter((show) => !knownEmail.has(show.id));
    if (newForTelegram.length > 0 || newForEmail.length > 0) {
      const subscriberVenues = await loadVenueNames();
      const result = await notifySubscribers(env, {
        newForTelegram,
        newForEmail,
        movieById,
        venueNames: subscriberVenues,
        seatLookup,
      });
      announced.telegram.push(...newForTelegram.map((show) => show.id));
      if (result.emailDelivered) {
        announced.email.push(...newForEmail.map((show) => show.id));
      }
      announcedChanged = true;
      console.log(
        `Subscriber alerts: ${newForTelegram.length} new show(s) for Telegram (${result.telegramFailures} failure(s)), ${result.emailCount} email(s)${result.emailDelivered ? "" : " failed and will retry"}.`,
      );
    }
    if (announcedChanged) {
      // Forget shows no longer listed so this record does not grow forever.
      const listed = new Set(shows.map((show) => show?.id));
      await env.DOOMSDAY_STATE.put(SUBSCRIBER_ANNOUNCED_KEY, JSON.stringify({
        telegram: [...new Set(announced.telegram)].filter((id) => listed.has(id)),
        email: [...new Set(announced.email)].filter((id) => listed.has(id)),
      }));
    }

    const status = {
      outcome: "ok",
      checkedAt: new Date().toISOString(),
      movieListed: Boolean(movie),
      availableCount: available.length,
      shows: available.slice(0, 12).map((show) => ({
        date: show.date,
        time: show.time,
        venue: venueNames.get(show.venueId) || "Star Cineplex",
        onlineSeats: Number(show.onlineSeats),
        bookingUrl: `https://starcineplex.com/shows/${encodeURIComponent(show.id)}/seats`,
      })),
      message: !movie
        ? "Movie is not in the public catalogue yet."
        : available.length > 0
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
    if (url.pathname === "/api/movies") {
      if (request.method !== "GET") {
        return new Response("Method not allowed", {
          status: 405,
          headers: { allow: "GET" },
        });
      }
      try {
        const movies = watchableMovies(await fetchCatalog());
        return Response.json({
          nowShowing: movies.filter(({ status }) => status === "now-showing"),
          comingSoon: movies.filter(({ status }) => status === "coming-soon"),
        }, {
          headers: { "cache-control": "public, max-age=300" },
        });
      } catch (error) {
        console.error("Movie list failed:", error.message);
        return Response.json({ ok: false, error: "Could not load the movie list." }, { status: 502 });
      }
    }
    if (url.pathname === "/api/manage") {
      try {
        return await handleManage(request, env);
      } catch (error) {
        console.error("Manage request failed:", error.message);
        return Response.json({ ok: false, error: "Could not update your alerts. Please try again." }, { status: 502 });
      }
    }
    if (url.pathname === "/api/manage-link") {
      try {
        return await handleManageLinkRequest(request, env);
      } catch (error) {
        console.error("Manage link request failed:", error.message);
        return Response.json({ ok: false, error: "Could not send the link. Please try again later." }, { status: 502 });
      }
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
  bestSeats,
  checkAvailability,
  watchableMovies,
  dhakaDateTime,
  eligibleShows,
  formatShow,
};
