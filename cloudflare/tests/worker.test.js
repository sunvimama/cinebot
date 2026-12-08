import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { dhakaDateTime, eligibleShows } from "../src/index.js";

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
      ["telegram", "telegram", "email", "email"],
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
