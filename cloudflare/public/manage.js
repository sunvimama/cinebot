const statusText = document.querySelector("#manage-status");
const form = document.querySelector("#prefs-form");
const emailAlerts = document.querySelector("#email-alerts");
const telegramAlerts = document.querySelector("#telegram-alerts");
const subscriberEmail = document.querySelector("#subscriber-email");
const telegramState = document.querySelector("#telegram-state");
const telegramButton = document.querySelector("#telegram-button");
const seats = document.querySelector("#seats");
const movieOptions = document.querySelector("#movie-picker");
const saveButton = document.querySelector("#save-button");
const unsubscribeButton = document.querySelector("#unsubscribe-button");
const saveStatus = document.querySelector("#save-status");

// The token is in the URL fragment so it is never sent to the server in a URL.
const token = new URLSearchParams(window.location.hash.slice(1)).get("token") || "";
let current = null;

// Shown at the top and next to the buttons, so it is visible wherever you are.
function setStatus(message, type = "") {
  statusText.textContent = message;
  statusText.className = `manage-intro${type ? ` ${type}` : ""}`;
  saveStatus.textContent = form.hidden ? "" : message;
  saveStatus.className = `save-status${type ? ` ${type}` : ""}`;
}

async function call(action, extra = {}) {
  const response = await fetch("/api/manage", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, action, ...extra }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.ok) {
    throw new Error(result.error || "Something went wrong. Please try again.");
  }
  return result;
}

const picker = window.createMoviePicker(movieOptions, {
  emptyText: "No movies selected: you will not get any alerts.",
});

function renderSubscriber(subscriber) {
  current = subscriber;
  subscriberEmail.textContent = subscriber.email;
  emailAlerts.checked = subscriber.emailAlerts;
  telegramAlerts.checked = subscriber.telegramAlerts;
  seats.value = String(subscriber.seats);
  telegramAlerts.disabled = !subscriber.telegramConnected;
  telegramButton.hidden = subscriber.owner;
  unsubscribeButton.textContent = subscriber.owner ? "Stop all alerts" : "Unsubscribe from everything";
  unsubscribeButton.disabled = false;
  telegramState.textContent = subscriber.owner
    ? "You are the watcher owner. Telegram goes to the owner chat set in Cloudflare."
    : subscriber.telegramConnected
      ? "Telegram is connected."
      : "Telegram is not connected.";
  telegramButton.textContent = subscriber.telegramConnected
    ? "Disconnect Telegram"
    : "Connect Telegram";
}

telegramButton.addEventListener("click", async () => {
  telegramButton.disabled = true;
  try {
    if (current.telegramConnected) {
      const result = await call("telegram-disconnect");
      renderSubscriber(result.subscriber);
      setStatus(result.message, "success");
    } else {
      const result = await call("telegram-link");
      setStatus("Opening Telegram. Press Start in the bot, then reload this page.");
      window.location.href = result.url;
    }
  } catch (error) {
    setStatus(error.message, "error");
  } finally {
    telegramButton.disabled = false;
  }
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  saveButton.disabled = true;
  saveButton.textContent = "Saving…";
  setStatus("Saving your changes…");
  let saved = false;
  try {
    const result = await call("save", {
      movies: picker.selected(),
      emailAlerts: emailAlerts.checked,
      telegramAlerts: telegramAlerts.checked,
      seats: Number(seats.value),
    });
    renderSubscriber(result.subscriber);
    const quiet = !result.subscriber.emailAlerts &&
      (!result.subscriber.telegramAlerts || !result.subscriber.telegramConnected);
    setStatus(
      quiet
        ? "Saved. All messages are stopped; your subscription stays so you can turn them back on."
        : result.subscriber.movies.length === 0
          ? "Saved. You are not watching any movies, so no alerts will be sent."
          : result.message,
      "success",
    );
    saved = true;
  } catch (error) {
    setStatus(error.message, "error");
  } finally {
    saveButton.disabled = false;
    saveButton.textContent = saved ? "Saved ✓" : "Save changes";
    if (saved) setTimeout(() => { saveButton.textContent = "Save changes"; }, 2500);
  }
});

unsubscribeButton.addEventListener("click", async () => {
  const owner = current?.owner;
  if (!window.confirm(owner ? "Stop all email and Telegram alerts?" : "Unsubscribe and delete your alert settings?")) return;
  unsubscribeButton.disabled = true;
  try {
    const result = await call("unsubscribe");
    if (owner) {
      renderSubscriber(result.subscriber);
      setStatus(result.message, "success");
      return;
    }
    form.hidden = true;
    setStatus(result.message, "success");
    history.replaceState(null, "", "/manage");
  } catch (error) {
    setStatus(error.message, "error");
    unsubscribeButton.disabled = false;
  }
});

async function start() {
  if (!/^[a-f0-9]{40}$/.test(token)) {
    setStatus("This manage link is incomplete. Use the link from your latest alert email, or request a new one on the home page.", "error");
    return;
  }
  try {
    const [settings, catalogue] = await Promise.all([
      call("get"),
      fetch("/api/movies").then((response) => (response.ok ? response.json() : {})),
    ]);
    renderSubscriber(settings.subscriber);
    picker.setMovies(catalogue, settings.subscriber.movies);
    form.hidden = false;
    setStatus("Change anything below, then press Save changes.");
  } catch (error) {
    setStatus(error.message, "error");
  }
}

start();
