const statusText = document.querySelector("#manage-status");
const form = document.querySelector("#prefs-form");
const emailAlerts = document.querySelector("#email-alerts");
const telegramAlerts = document.querySelector("#telegram-alerts");
const subscriberEmail = document.querySelector("#subscriber-email");
const telegramState = document.querySelector("#telegram-state");
const telegramButton = document.querySelector("#telegram-button");
const seats = document.querySelector("#seats");
const movieOptions = document.querySelector("#movie-options");
const saveButton = document.querySelector("#save-button");
const unsubscribeButton = document.querySelector("#unsubscribe-button");

// The token is in the URL fragment so it is never sent to the server in a URL.
const token = new URLSearchParams(window.location.hash.slice(1)).get("token") || "";
let current = null;

function setStatus(message, type = "") {
  statusText.textContent = message;
  statusText.className = `manage-intro${type ? ` ${type}` : ""}`;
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

function movieRow(movie, checked) {
  const label = document.createElement("label");
  label.className = "movie-option";
  const box = document.createElement("input");
  box.type = "checkbox";
  box.name = "movies";
  box.value = movie.slug;
  box.checked = checked;
  const name = document.createElement("span");
  name.textContent = movie.title;
  label.append(box, name);
  if (movie.note) {
    const note = document.createElement("small");
    note.textContent = movie.note;
    label.append(note);
  }
  return label;
}

function renderMovies(catalogue, watched) {
  const groups = [
    ["Now showing", catalogue.nowShowing || []],
    ["Coming soon", (catalogue.comingSoon || []).map((movie) => ({ ...movie, note: movie.releaseDate }))],
  ];
  const listed = new Set(groups.flatMap(([, movies]) => movies.map(({ slug }) => slug)));
  const unlisted = watched
    .filter((slug) => !listed.has(slug))
    .map((slug) => ({ slug, title: slug, note: "no longer listed" }));
  if (unlisted.length) groups.push(["Other movies you watch", unlisted]);

  movieOptions.replaceChildren(...groups
    .filter(([, movies]) => movies.length > 0)
    .map(([title, movies]) => {
      const group = document.createElement("div");
      group.className = "movie-group";
      const heading = document.createElement("p");
      heading.className = "movie-group-title";
      heading.textContent = title;
      group.append(heading, ...movies.map((movie) => movieRow(movie, watched.includes(movie.slug))));
      return group;
    }));
}

function renderSubscriber(subscriber) {
  current = subscriber;
  subscriberEmail.textContent = subscriber.email;
  emailAlerts.checked = subscriber.emailAlerts;
  telegramAlerts.checked = subscriber.telegramAlerts;
  seats.value = String(subscriber.seats);
  telegramAlerts.disabled = !subscriber.telegramConnected;
  telegramState.textContent = subscriber.telegramConnected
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
  try {
    const result = await call("save", {
      movies: [...movieOptions.querySelectorAll("input[name=movies]:checked")].map((box) => box.value),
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
  } catch (error) {
    setStatus(error.message, "error");
  } finally {
    saveButton.disabled = false;
  }
});

unsubscribeButton.addEventListener("click", async () => {
  if (!window.confirm("Unsubscribe and delete your alert settings?")) return;
  unsubscribeButton.disabled = true;
  try {
    const result = await call("unsubscribe");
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
    renderMovies(catalogue, settings.subscriber.movies);
    form.hidden = false;
    setStatus("Change anything below, then press Save changes.");
  } catch (error) {
    setStatus(error.message, "error");
  }
}

start();
