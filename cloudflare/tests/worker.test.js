import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import {
  bestSeats,
  dhakaDateTime,
  eligibleShows,
  watchableMovies,
} from "../src/index.js";

const movieId = "movie-test";
const orgId = "0ab00001-0000-0000-0000-000000000001";

function show(id, overrides = {}) {
  return {
    id,
    movieId,
    ownerOrgId: orgId,
    date: "2026-12-09",
    time: "12:00",
    status: "Selling",
    onlineSeats: 2,
    venueId: "venue",
    ...overrides,
  };
}

function memoryKV(initial = []) {
  const values = new Map(initial);
  return {
    values,
    async get(key) {
      return values.get(key) || null;
    },
    async put(key, value) {
      values.set(key, value);
    },
    async delete(key) {
      values.delete(key);
    },
    async list({ prefix, limit }) {
      const allKeys = [...values.keys()]
        .filter((name) => name.startsWith(prefix))
        .sort();
      return {
        keys: allKeys.slice(0, limit).map((name) => ({ name })),
        list_complete: allKeys.length <= limit,
      };
    },
  };
}

// Three rows (A-C) of four seats; every seat free unless listed in `taken`.
function seatGrid(taken = [], { aisleAfter = null } = {}) {
  const seats = [];
  for (const row of ["A", "B", "C"]) {
    for (let number = 1; number <= 4; number += 1) {
      const label = `${row}${number}`;
      seats.push({
        seatId: label,
        label,
        row,
        column: aisleAfter !== null && number > aisleAfter ? number + 1 : number,
        width: 1,
        category: "regular",
        status: taken.includes(label) ? "Booked" : "Available",
        onlineLocked: false,
        onlineHold: false,
      });
    }
  }
  return seats;
}

function futureDate(days = 2) {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

test("Dhaka clock uses Bangladesh local date and time", () => {
  assert.deepEqual(dhakaDateTime(new Date("2026-12-08T06:00:00.000Z")), {
    date: "2026-12-08",
    minutes: 12 * 60,
  });
});

test("keeps future Star Cineplex selling shows at or after noon", () => {
  const now = new Date("2026-12-08T06:00:00.000Z");
  const eligible = eligibleShows(
    [
      show("noon"),
      show("before-noon", { time: "11:59" }),
      show("sold-out", { onlineSeats: 0 }),
      show("closed", { status: "Closed" }),
      show("other-org", { ownerOrgId: "other-org" }),
      show("past", { date: "2026-12-08", time: "11:00" }),
      show("bad-time", { time: "29:00" }),
    ],
    movieId,
    now,
  );

  assert.deepEqual(eligible.map(({ id }) => id), ["noon"]);
});

test("excludes shows that have already started today", () => {
  const now = new Date("2026-12-09T06:30:00.000Z");
  const eligible = eligibleShows(
    [
      show("started", { date: "2026-12-09", time: "12:30" }),
      show("later", { date: "2026-12-09", time: "13:00" }),
    ],
    movieId,
    now,
  );

  assert.deepEqual(eligible.map(({ id }) => id), ["later"]);
});

test("status endpoint returns a starting state before the first cron run", async () => {
  const response = await worker.fetch(
    new Request("https://watcher.example/api/status"),
    { DOOMSDAY_STATE: { get: async () => null } },
  );
  const status = await response.json();

  assert.equal(response.status, 200);
  assert.equal(status.outcome, "starting");
  assert.equal(status.checkedAt, null);
});

test("test alert endpoint rejects requests without the private key", async () => {
  const response = await worker.fetch(
    new Request("https://watcher.example/test-alert", { method: "POST" }),
    {
      TEST_SECRET: "private-test-key",
      TELEGRAM_BOT_TOKEN: "not-used",
      TELEGRAM_CHAT_ID: "not-used",
    },
  );

  assert.equal(response.status, 401);
});

test("test alert sends Telegram and email through the configured relay", async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), options });
    return Response.json({ ok: true });
  };

  try {
    const response = await worker.fetch(
      new Request("https://watcher.example/test-alert", {
        method: "POST",
        headers: { authorization: "Bearer private-test-key" },
      }),
      {
        TEST_SECRET: "private-test-key",
        TELEGRAM_BOT_TOKEN: "bot-token",
        TELEGRAM_CHAT_ID: "chat-id",
        EMAIL_WEBHOOK_URL: "https://script.google.com/macros/s/deployment-id/exec",
        EMAIL_WEBHOOK_SECRET: "relay-secret",
      },
    );
    const result = await response.json();

    assert.equal(response.status, 200);
    assert.deepEqual(result.channels, ["Telegram", "email"]);
    assert.equal(requests.length, 2);
    assert.match(requests[0].url, /^https:\/\/api\.telegram\.org\//);
    assert.equal(
      requests[1].url,
      "https://script.google.com/macros/s/deployment-id/exec",
    );
    assert.deepEqual(JSON.parse(requests[1].options.body), {
      secret: "relay-secret",
      subject: "[Test] Doomsday watcher notifications",
      text: [
        "Doomsday watcher test alert.",
        "This confirms the deployed Worker can reach your notification channels.",
        "This is a test only; no tickets were booked.",
      ].join("\n"),
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("scheduled detection emails a newly released show once", async () => {
  const originalFetch = globalThis.fetch;
  const subscriber = {
    email: "friend@example.com",
    active: true,
    emailVerified: true,
    telegramChatId: "friend-chat",
    unsubscribeToken: "a".repeat(40),
  };
  const storedState = memoryKV([
    ["subscriber:" + "b".repeat(64), JSON.stringify(subscriber)],
  ]);
  const notifications = [];
  const releasedShow = show("released-show", {
    date: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10),
    time: "13:00",
  });
  const emailUrl = "https://script.google.com/macros/s/deployment-id/exec";

  globalThis.fetch = async (input, options) => {
    const url = String(input);
    if (url.endsWith("/catalog/api/movies")) {
      return Response.json([
        {
          id: movieId,
          slug: "avengers-doomsday",
          organizerSlug: "star-cineplex",
        },
      ]);
    }
    if (url.endsWith("/inventory/api/shows")) {
      return Response.json([releasedShow]);
    }
    if (url.endsWith("/catalog/api/venues")) {
      return Response.json([
        { id: "venue", ownerOrgId: orgId, name: { en: "Test Cinema" } },
      ]);
    }
    if (url.endsWith("/released-show/availability")) {
      return Response.json({ seats: seatGrid() });
    }
    if (url.startsWith("https://api.telegram.org/")) {
      const body = JSON.parse(options.body);
      notifications.push({ channel: "telegram", body });
      if (body.chat_id === "friend-chat") {
        return Response.json({ ok: false });
      }
      return Response.json({ ok: true });
    }
    if (url === emailUrl) {
      notifications.push({ channel: "email", body: JSON.parse(options.body) });
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected request to ${url}`);
  };

  const env = {
    DOOMSDAY_STATE: {
      get: storedState.get,
      put: storedState.put,
      delete: storedState.delete,
      list: storedState.list,
    },
    TELEGRAM_BOT_TOKEN: "bot-token",
    TELEGRAM_CHAT_ID: "chat-id",
    EMAIL_WEBHOOK_URL: emailUrl,
    EMAIL_WEBHOOK_SECRET: "relay-secret",
    PUBLIC_BASE_URL: "https://watcher.example",
  };

  try {
    await worker.scheduled({}, env);
    await worker.scheduled({}, env);

    assert.deepEqual(
      notifications.map(({ channel }) => channel),
      ["telegram", "email", "telegram", "email"],
    );
    assert.deepEqual(
      notifications.filter(({ channel }) => channel === "telegram")
        .map(({ body }) => body.chat_id),
      ["chat-id", "friend-chat"],
    );
    const subscriberEmail = notifications.find(
      ({ channel, body }) => channel === "email" && Array.isArray(body.deliveries),
    );
    assert.equal(subscriberEmail.body.deliveries[0].to, "friend@example.com");
    assert.match(
      subscriberEmail.body.deliveries[0].text,
      /https:\/\/watcher\.example\/api\/unsubscribe\?token=/,
    );
    assert.match(
      subscriberEmail.body.deliveries[0].text,
      /https:\/\/watcher\.example\/manage#token=a{40}/,
    );
    assert.match(subscriberEmail.body.deliveries[0].text, /Suggested seats \(together, near the middle, regular\): B2, B3/);
    const state = JSON.parse(storedState.values.get("notification-state-v1"));
    assert.deepEqual(state.telegram, ["released-show"]);
    assert.deepEqual(state.email, ["released-show"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("retries the owner's Telegram alert after a delivery failure", async () => {
  const originalFetch = globalThis.fetch;
  const kv = memoryKV();
  let telegramAttempts = 0;
  let emailAttempts = 0;
  const releasedShow = show("retry-show", {
    date: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10),
    time: "13:00",
  });
  const emailUrl = "https://script.example/relay";

  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/catalog/api/movies")) {
      return Response.json([{
        id: movieId,
        slug: "avengers-doomsday",
        organizerSlug: "star-cineplex",
      }]);
    }
    if (url.endsWith("/inventory/api/shows")) {
      return Response.json([releasedShow]);
    }
    if (url.endsWith("/catalog/api/venues")) {
      return Response.json([{ id: "venue", ownerOrgId: orgId, name: { en: "Test" } }]);
    }
    if (url.startsWith("https://api.telegram.org/")) {
      telegramAttempts += 1;
      return Response.json({ ok: telegramAttempts > 1 });
    }
    if (url === emailUrl) {
      emailAttempts += 1;
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected request to ${url}`);
  };

  const env = {
    DOOMSDAY_STATE: kv,
    TELEGRAM_BOT_TOKEN: "bot-token",
    TELEGRAM_CHAT_ID: "owner-chat",
    EMAIL_WEBHOOK_URL: emailUrl,
    EMAIL_WEBHOOK_SECRET: "relay-secret",
  };

  try {
    await worker.scheduled({}, env);
    await worker.scheduled({}, env);
    await worker.scheduled({}, env);

    assert.equal(telegramAttempts, 2);
    assert.equal(emailAttempts, 1);
    const state = JSON.parse(kv.values.get("notification-state-v1"));
    assert.deepEqual(state.telegram, ["retry-show"]);
    assert.deepEqual(state.email, ["retry-show"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("retries the owner's email alert without repeating delivered Telegram", async () => {
  const originalFetch = globalThis.fetch;
  const kv = memoryKV();
  let telegramAttempts = 0;
  let emailAttempts = 0;
  const releasedShow = show("email-retry-show", {
    date: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10),
    time: "13:00",
  });
  const emailUrl = "https://script.example/relay";

  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/catalog/api/movies")) {
      return Response.json([{
        id: movieId,
        slug: "avengers-doomsday",
        organizerSlug: "star-cineplex",
      }]);
    }
    if (url.endsWith("/inventory/api/shows")) {
      return Response.json([releasedShow]);
    }
    if (url.endsWith("/catalog/api/venues")) {
      return Response.json([{ id: "venue", ownerOrgId: orgId, name: { en: "Test" } }]);
    }
    if (url.startsWith("https://api.telegram.org/")) {
      telegramAttempts += 1;
      return Response.json({ ok: true });
    }
    if (url === emailUrl) {
      emailAttempts += 1;
      return emailAttempts === 1
        ? Response.json({ ok: false, error: "Temporary relay failure" }, { status: 502 })
        : Response.json({ ok: true });
    }
    throw new Error(`Unexpected request to ${url}`);
  };

  const env = {
    DOOMSDAY_STATE: kv,
    TELEGRAM_BOT_TOKEN: "bot-token",
    TELEGRAM_CHAT_ID: "owner-chat",
    EMAIL_WEBHOOK_URL: emailUrl,
    EMAIL_WEBHOOK_SECRET: "relay-secret",
  };

  try {
    await assert.rejects(worker.scheduled({}, env), /Temporary relay failure/);
    await worker.scheduled({}, env);
    await worker.scheduled({}, env);

    assert.equal(telegramAttempts, 1);
    assert.equal(emailAttempts, 2);
    const state = JSON.parse(kv.values.get("notification-state-v1"));
    assert.deepEqual(state.telegram, ["email-retry-show"]);
    assert.deepEqual(state.email, ["email-retry-show"]);
    const status = JSON.parse(kv.values.get("latest-run-status-v1"));
    assert.equal(status.outcome, "ok");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("signup verifies email, links a private Telegram chat, and unsubscribes", async () => {
  const originalFetch = globalThis.fetch;
  const kv = memoryKV();
  const requests = [];
  globalThis.fetch = async (input, options = {}) => {
    const url = String(input);
    requests.push({ url, options });
    if (url === "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
      return Response.json({ success: true, hostname: "watcher.example" });
    }
    if (url === "https://script.example/relay") {
      return Response.json({ ok: true });
    }
    if (url.endsWith("/getMe")) {
      return Response.json({ ok: true, result: { username: "test_bot" } });
    }
    if (url.endsWith("/sendMessage")) {
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected request to ${url}`);
  };

  const env = {
    DOOMSDAY_STATE: kv,
    PUBLIC_BASE_URL: "https://watcher.example",
    TURNSTILE_SITE_KEY: "public-site-key",
    TURNSTILE_SECRET_KEY: "private-turnstile-key",
    EMAIL_WEBHOOK_URL: "https://script.example/relay",
    EMAIL_WEBHOOK_SECRET: "private-relay-key",
    TELEGRAM_BOT_TOKEN: "bot-token",
    TELEGRAM_WEBHOOK_SECRET: "webhook-secret",
  };

  try {
    const signupResponse = await worker.fetch(
      new Request("https://watcher.example/api/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "Friend@Example.com",
          turnstileToken: "turnstile-proof",
        }),
      }),
      env,
    );
    const signupResult = await signupResponse.json();
    assert.equal(signupResponse.status, 202);
    assert.match(signupResult.message, /Check your email/);

    const relayRequest = requests.find(({ url }) => url === env.EMAIL_WEBHOOK_URL);
    const relayBody = JSON.parse(relayRequest.options.body);
    assert.equal(relayBody.to, "friend@example.com");
    const confirmationUrl = relayBody.text.match(/https:\/\/watcher\.example\/api\/verify-email\?token=[a-f0-9]+/)[0];
    const confirmationPage = await worker.fetch(
      new Request(confirmationUrl),
      env,
    );
    assert.equal(confirmationPage.status, 200);
    assert.match(await confirmationPage.text(), /Confirm subscription/);
    const subscriberKey = [...kv.values.keys()].find((key) => key.startsWith("subscriber:"));
    let subscriber = JSON.parse(kv.values.get(subscriberKey));
    assert.equal(subscriber.active, false);

    const verificationResponse = await worker.fetch(
      new Request("https://watcher.example/api/verify-email", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          token: new URL(confirmationUrl).searchParams.get("token"),
        }),
      }),
      env,
    );
    const verificationHtml = await verificationResponse.text();
    assert.equal(verificationResponse.status, 200);

    const telegramUrl = verificationHtml.match(/https:\/\/t\.me\/test_bot\?start=[a-f0-9]+/)[0];
    const linkToken = new URL(telegramUrl).searchParams.get("start");
    subscriber = JSON.parse(kv.values.get(subscriberKey));
    assert.equal(subscriber.active, true);
    assert.equal(subscriber.emailVerified, true);

    const linkResponse = await worker.fetch(
      new Request("https://watcher.example/api/telegram-webhook", {
        method: "POST",
        headers: { "x-telegram-bot-api-secret-token": "webhook-secret" },
        body: JSON.stringify({
          message: {
            chat: { id: 12345, type: "private" },
            text: `/start ${linkToken}`,
          },
        }),
      }),
      env,
    );
    assert.equal(linkResponse.status, 200);
    subscriber = JSON.parse(kv.values.get(subscriberKey));
    assert.equal(subscriber.telegramChatId, "12345");

    const unsubscribeUrl = `https://watcher.example/api/unsubscribe?token=${subscriber.unsubscribeToken}`;
    const unsubscribePage = await worker.fetch(new Request(unsubscribeUrl), env);
    assert.equal(unsubscribePage.status, 200);
    const unsubscribeResponse = await worker.fetch(
      new Request("https://watcher.example/api/unsubscribe", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: subscriber.unsubscribeToken }),
      }),
      env,
    );
    assert.equal(unsubscribeResponse.status, 200);
    assert.equal(kv.values.has(subscriberKey), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("signup refuses rejected or off-host Turnstile tokens", async () => {
  const originalFetch = globalThis.fetch;
  const kv = memoryKV();
  let relayCalled = false;
  let turnstileResult = { success: false, hostname: "watcher.example" };
  globalThis.fetch = async (url) => {
    if (String(url) === "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
      return Response.json(turnstileResult);
    }
    relayCalled = true;
    return Response.json({ ok: true });
  };

  try {
    const makeRequest = () => worker.fetch(
      new Request("https://watcher.example/api/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "friend@example.com",
          turnstileToken: "rejected-proof",
        }),
      }),
      {
        DOOMSDAY_STATE: kv,
        PUBLIC_BASE_URL: "https://watcher.example",
        TURNSTILE_SITE_KEY: "public-site-key",
        TURNSTILE_SECRET_KEY: "private-turnstile-key",
        EMAIL_WEBHOOK_URL: "https://script.example/relay",
        EMAIL_WEBHOOK_SECRET: "private-relay-key",
      },
    );
    const rejectedResponse = await makeRequest();
    const rejectedResult = await rejectedResponse.json();
    turnstileResult = { success: true, hostname: "other.example" };
    const offHostResponse = await makeRequest();
    const offHostResult = await offHostResponse.json();

    assert.equal(rejectedResponse.status, 400);
    assert.equal(rejectedResult.ok, false);
    assert.equal(offHostResponse.status, 400);
    assert.equal(offHostResult.ok, false);
    assert.equal(kv.values.size, 0);
    assert.equal(relayCalled, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("best seats prefers a side-by-side block in the middle of the hall", () => {
  assert.deepEqual(bestSeats(seatGrid(), 2), {
    labels: ["B2", "B3"],
    together: true,
    category: "regular",
  });
  // Middle taken: the next best block wins.
  assert.deepEqual(bestSeats(seatGrid(["B2", "B3"]), 2).labels, ["A2", "A3"]);
});

test("best seats does not join seats across an aisle and falls back to any seats", () => {
  // Aisle between seat 2 and 3 in every row, and only single seats left on
  // each side of the aisle: no pair together is possible.
  const seats = seatGrid(
    ["A1", "A4", "B1", "B4", "C1", "C4"],
    { aisleAfter: 2 },
  ).map((seat) => (["A2", "C3"].includes(seat.label) ? { ...seat, status: "Booked" } : seat));
  const result = bestSeats(seats, 2);
  assert.equal(result.together, false);
  assert.deepEqual(result.labels.sort(), ["B2", "B3"]);
  assert.equal(bestSeats(seatGrid(), 13), null);
});

test("movie list offers now-showing and coming-soon movies only", () => {
  const base = { organizerSlug: "star-cineplex", approvalStatus: "Approved" };
  const movies = watchableMovies([
    { ...base, id: "1", slug: "now", title: { en: "Now" }, isNowShowing: true },
    { ...base, id: "2", slug: "soon", title: { en: "Soon" }, isUpcoming: true },
    { ...base, id: "3", slug: "old", title: { en: "Old" }, isNowShowing: true, manuallyArchivedAtUtc: "2026-01-01" },
    { ...base, id: "4", slug: "neither", title: { en: "Neither" } },
    { ...base, id: "5", slug: "other", organizerSlug: "other", isNowShowing: true },
  ]);
  assert.deepEqual(movies.map(({ slug, status }) => [slug, status]), [
    ["now", "now-showing"],
    ["soon", "coming-soon"],
  ]);
});

function catalogueFetch({ shows, extra = () => null, log = [] }) {
  return async (input, options = {}) => {
    const url = String(input);
    const custom = await extra(url, options);
    if (custom) return custom;
    if (url.endsWith("/catalog/api/movies")) {
      return Response.json([
        { id: movieId, slug: "avengers-doomsday", organizerSlug: "star-cineplex", isUpcoming: true, title: { en: "Avengers: Doomsday" } },
        { id: "dune-id", slug: "dune-part-three", organizerSlug: "star-cineplex", isNowShowing: true, title: { en: "Dune: Part Three" } },
      ]);
    }
    if (url.endsWith("/inventory/api/shows")) return Response.json(shows());
    if (url.endsWith("/catalog/api/venues")) {
      return Response.json([{ id: "venue", ownerOrgId: orgId, name: { en: "Test Cinema" } }]);
    }
    if (url.includes("/availability")) return Response.json({ seats: seatGrid() });
    if (url.startsWith("https://api.telegram.org/")) {
      log.push({ channel: "telegram", body: JSON.parse(options.body) });
      return Response.json({ ok: true });
    }
    if (url === "https://script.example/relay") {
      log.push({ channel: "email", body: JSON.parse(options.body) });
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected request to ${url}`);
  };
}

test("subscribers get alerts only for the movies they chose and the channels left on", async () => {
  const originalFetch = globalThis.fetch;
  const log = [];
  const watcher = {
    email: "dune@example.com",
    active: true,
    emailVerified: true,
    telegramChatId: "dune-chat",
    unsubscribeToken: "c".repeat(40),
    movies: ["dune-part-three"],
    seats: 1,
  };
  const emailOff = {
    ...watcher,
    email: "quiet@example.com",
    telegramChatId: "quiet-chat",
    unsubscribeToken: "d".repeat(40),
    emailAlerts: false,
  };
  const doomsdayOnly = {
    ...watcher,
    email: "doom@example.com",
    telegramChatId: "doom-chat",
    unsubscribeToken: "e".repeat(40),
    movies: ["avengers-doomsday"],
  };
  const kv = memoryKV([
    ["subscriber:1", JSON.stringify(watcher)],
    ["subscriber:2", JSON.stringify(emailOff)],
    ["subscriber:3", JSON.stringify(doomsdayOnly)],
  ]);
  const existing = show("dune-existing", { movieId: "dune-id", date: futureDate(), time: "15:00" });
  let shows = [existing];
  globalThis.fetch = catalogueFetch({ shows: () => shows, log });
  const env = {
    DOOMSDAY_STATE: kv,
    TELEGRAM_BOT_TOKEN: "bot-token",
    TELEGRAM_CHAT_ID: "owner-chat",
    EMAIL_WEBHOOK_URL: "https://script.example/relay",
    EMAIL_WEBHOOK_SECRET: "relay-secret",
    PUBLIC_BASE_URL: "https://watcher.example",
  };

  try {
    // First run only records shows that were already on sale.
    await worker.scheduled({}, env);
    assert.equal(log.length, 0);

    shows = [existing, show("dune-new", { movieId: "dune-id", date: futureDate(), time: "18:00" })];
    await worker.scheduled({}, env);
    await worker.scheduled({}, env);

    const telegramChats = log.filter(({ channel }) => channel === "telegram").map(({ body }) => body.chat_id);
    assert.deepEqual(telegramChats.sort(), ["dune-chat", "quiet-chat"]);
    const emails = log.filter(({ channel }) => channel === "email");
    assert.equal(emails.length, 1);
    assert.deepEqual(emails[0].body.deliveries.map(({ to }) => to), ["dune@example.com"]);
    const text = emails[0].body.deliveries[0].text;
    assert.match(text, /Dune: Part Three/);
    assert.match(text, /shows\/dune-new\/seats/);
    assert.doesNotMatch(text, /dune-existing/);
    assert.match(text, /Suggested seats \(together, near the middle, regular\): B2/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("manage link changes movies, stops alerts, and unsubscribes", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = catalogueFetch({ shows: () => [] });
  const token = "f".repeat(40);
  const kv = memoryKV([
    ["subscriber:hash", JSON.stringify({
      email: "friend@example.com",
      active: true,
      emailVerified: true,
      telegramChatId: "123",
      unsubscribeToken: token,
    })],
    [`unsubscribe:${token}`, "hash"],
  ]);
  const env = { DOOMSDAY_STATE: kv, PUBLIC_BASE_URL: "https://watcher.example" };
  const manage = (body) => worker.fetch(new Request("https://watcher.example/api/manage", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, ...body }),
  }), env);

  try {
    const current = await (await manage({ action: "get" })).json();
    assert.deepEqual(current.subscriber, {
      email: "friend@example.com",
      movies: ["avengers-doomsday"],
      seats: 2,
      emailAlerts: true,
      telegramAlerts: true,
      telegramConnected: true,
      owner: false,
    });

    const rejected = await manage({
      action: "save",
      movies: ["not-a-real-movie"],
      emailAlerts: true,
      telegramAlerts: true,
      seats: 2,
    });
    assert.equal(rejected.status, 400);

    const saved = await (await manage({
      action: "save",
      movies: ["dune-part-three"],
      emailAlerts: false,
      telegramAlerts: true,
      seats: 4,
    })).json();
    assert.equal(saved.ok, true);
    const stored = JSON.parse(kv.values.get("subscriber:hash"));
    assert.deepEqual(stored.movies, ["dune-part-three"]);
    assert.equal(stored.emailAlerts, false);
    assert.equal(stored.seats, 4);

    const wrongToken = await worker.fetch(new Request("https://watcher.example/api/manage", {
      method: "POST",
      body: JSON.stringify({ token: "0".repeat(40), action: "get" }),
    }), env);
    assert.equal(wrongToken.status, 404);

    const gone = await (await manage({ action: "unsubscribe" })).json();
    assert.equal(gone.ok, true);
    assert.equal(kv.values.has("subscriber:hash"), false);
    assert.equal(kv.values.has(`unsubscribe:${token}`), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Telegram /stop disconnects the chat and keeps email alerts", async () => {
  const originalFetch = globalThis.fetch;
  const log = [];
  globalThis.fetch = catalogueFetch({ shows: () => [], log });
  const kv = memoryKV([
    ["subscriber:" + "9".repeat(64), JSON.stringify({
      email: "friend@example.com",
      active: true,
      emailVerified: true,
      telegramChatId: "555",
      unsubscribeToken: "a".repeat(40),
    })],
  ]);
  // The command looks the record up by the email's hash.
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("friend@example.com"));
  const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  kv.values.set(`subscriber:${hash}`, kv.values.get("subscriber:" + "9".repeat(64)));
  kv.values.delete("subscriber:" + "9".repeat(64));

  try {
    const response = await worker.fetch(new Request("https://watcher.example/api/telegram-webhook", {
      method: "POST",
      headers: { "x-telegram-bot-api-secret-token": "webhook-secret" },
      body: JSON.stringify({ message: { chat: { id: 555, type: "private" }, text: "/stop" } }),
    }), {
      DOOMSDAY_STATE: kv,
      TELEGRAM_BOT_TOKEN: "bot-token",
      TELEGRAM_WEBHOOK_SECRET: "webhook-secret",
      PUBLIC_BASE_URL: "https://watcher.example",
    });
    assert.equal(response.status, 200);
    const stored = JSON.parse(kv.values.get(`subscriber:${hash}`));
    assert.equal(stored.telegramChatId, null);
    assert.equal(stored.active, true);
    assert.match(log[0].body.text, /Telegram alerts are stopped/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("manage-link request emails an unsubscribed address that it has no alerts", async () => {
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (input, options = {}) => {
    const url = String(input);
    if (url.includes("turnstile")) return Response.json({ success: true, hostname: "watcher.example" });
    if (url === "https://script.example/relay") {
      sent.push(JSON.parse(options.body));
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected request to ${url}`);
  };
  const kv = memoryKV();
  const env = {
    DOOMSDAY_STATE: kv,
    PUBLIC_BASE_URL: "https://watcher.example",
    TURNSTILE_SITE_KEY: "site",
    TURNSTILE_SECRET_KEY: "secret",
    EMAIL_WEBHOOK_URL: "https://script.example/relay",
    EMAIL_WEBHOOK_SECRET: "relay",
  };
  const request = () => worker.fetch(new Request("https://watcher.example/api/manage-link", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "Nobody@Example.com", turnstileToken: "ok" }),
  }), env);

  try {
    assert.equal((await request()).status, 202);
    assert.equal((await request()).status, 202);
    assert.equal(sent.length, 1, "second request is rate limited");
    assert.equal(sent[0].to, "nobody@example.com");
    assert.match(sent[0].text, /no active subscription/);
    assert.match(sent[0].text, /https:\/\/watcher\.example\//);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("owner can pause alerts and choose movies through the manage link", async () => {
  const originalFetch = globalThis.fetch;
  const log = [];
  let shows = [];
  globalThis.fetch = catalogueFetch({
    shows: () => shows,
    log,
    extra: (url) => (url.includes("turnstile")
      ? Response.json({ success: true, hostname: "watcher.example" })
      : null),
  });
  const kv = memoryKV();
  const env = {
    DOOMSDAY_STATE: kv,
    TELEGRAM_BOT_TOKEN: "bot-token",
    TELEGRAM_CHAT_ID: "owner-chat",
    TELEGRAM_WEBHOOK_SECRET: "webhook-secret",
    EMAIL_WEBHOOK_URL: "https://script.example/relay",
    EMAIL_WEBHOOK_SECRET: "relay-secret",
    PUBLIC_BASE_URL: "https://watcher.example",
    TURNSTILE_SITE_KEY: "site",
    TURNSTILE_SECRET_KEY: "secret",
    OWNER_EMAIL: "Owner@Example.com",
  };

  try {
    // Asking for a manage link with the owner address emails an owner link.
    await worker.fetch(new Request("https://watcher.example/api/manage-link", {
      method: "POST",
      body: JSON.stringify({ email: "owner@example.com", turnstileToken: "ok" }),
    }), env);
    const linkEmail = log.find(({ channel }) => channel === "email");
    assert.equal(linkEmail.body.to, "owner@example.com");
    const token = linkEmail.body.text.match(/manage#token=([a-f0-9]{40})/)[1];
    const manage = async (body) => (await worker.fetch(new Request("https://watcher.example/api/manage", {
      method: "POST",
      body: JSON.stringify({ token, ...body }),
    }), env)).json();

    const view = await manage({ action: "get" });
    assert.equal(view.subscriber.owner, true);
    assert.deepEqual(view.subscriber.movies, ["avengers-doomsday"]);

    // Watch Dune only, with email off.
    await manage({ action: "save", movies: ["dune-part-three"], emailAlerts: false, telegramAlerts: true, seats: 1 });
    log.length = 0;
    shows = [
      show("doom-new", { date: futureDate(), time: "14:00" }),
      show("dune-new", { movieId: "dune-id", date: futureDate(), time: "15:00" }),
    ];
    await worker.scheduled({}, env);
    const ownerTelegram = log.filter(({ channel, body }) => channel === "telegram" && body.chat_id === "owner-chat");
    assert.equal(ownerTelegram.length, 1);
    assert.match(ownerTelegram[0].body.text, /dune-new/);
    assert.doesNotMatch(ownerTelegram[0].body.text, /doom-new/);
    assert.equal(log.filter(({ channel }) => channel === "email").length, 0);

    // Stop everything: no more owner messages for new shows.
    const stopped = await manage({ action: "unsubscribe" });
    assert.equal(stopped.subscriber.emailAlerts, false);
    assert.equal(stopped.subscriber.telegramAlerts, false);
    log.length = 0;
    shows = [...shows, show("dune-later", { movieId: "dune-id", date: futureDate(3), time: "15:00" })];
    await worker.scheduled({}, env);
    assert.equal(log.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("owner Telegram /stop pauses owner Telegram alerts", async () => {
  const originalFetch = globalThis.fetch;
  const log = [];
  globalThis.fetch = catalogueFetch({ shows: () => [], log });
  const kv = memoryKV();
  try {
    await worker.fetch(new Request("https://watcher.example/api/telegram-webhook", {
      method: "POST",
      headers: { "x-telegram-bot-api-secret-token": "webhook-secret" },
      body: JSON.stringify({ message: { chat: { id: 777, type: "private" }, text: "/stop" } }),
    }), {
      DOOMSDAY_STATE: kv,
      TELEGRAM_BOT_TOKEN: "bot-token",
      TELEGRAM_CHAT_ID: "777",
      TELEGRAM_WEBHOOK_SECRET: "webhook-secret",
      PUBLIC_BASE_URL: "https://watcher.example",
    });
    assert.equal(JSON.parse(kv.values.get("owner-prefs-v1")).telegramAlerts, false);
    assert.match(log[0].body.text, /Owner Telegram alerts are stopped/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
