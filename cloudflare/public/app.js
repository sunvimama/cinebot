const statusIndicator = document.querySelector("#status-indicator");
const statusTitle = document.querySelector("#status-title");
const statusMessage = document.querySelector("#status-message");
const lastCheck = document.querySelector("#last-check");
const showCount = document.querySelector("#show-count");
const showsSection = document.querySelector("#shows-section");
const showList = document.querySelector("#show-list");
const testForm = document.querySelector("#test-form");
const testButton = document.querySelector("#test-button");
const testSecret = document.querySelector("#test-secret");
const testResult = document.querySelector("#test-result");
const signupForm = document.querySelector("#signup-form");
const signupEmail = document.querySelector("#signup-email");
const signupButton = document.querySelector("#signup-button");
const signupResult = document.querySelector("#signup-result");
const turnstileContainer = document.querySelector("#turnstile-widget");
const movieOptions = document.querySelector("#movie-options");
const signupSeats = document.querySelector("#signup-seats");
const manageForm = document.querySelector("#manage-form");
const manageEmail = document.querySelector("#manage-email");
const manageButton = document.querySelector("#manage-button");
const manageResult = document.querySelector("#manage-result");
const manageTurnstile = document.querySelector("#manage-turnstile");
let turnstileWidgetId;
let turnstileToken = "";
let manageWidgetId;
let manageToken = "";

function setManageMessage(message, type = "") {
  manageResult.textContent = message;
  manageResult.className = `signup-result${type ? ` ${type}` : ""}`;
}

function movieGroup(title, movies) {
  const group = document.createElement("div");
  group.className = "movie-group";
  const heading = document.createElement("p");
  heading.className = "movie-group-title";
  heading.textContent = title;
  group.append(heading);
  for (const movie of movies) {
    const label = document.createElement("label");
    label.className = "movie-option";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.name = "movies";
    box.value = movie.slug;
    box.checked = movie.slug === "avengers-doomsday";
    const name = document.createElement("span");
    name.textContent = movie.title;
    label.append(box, name);
    if (movie.status === "coming-soon" && movie.releaseDate) {
      const date = document.createElement("small");
      date.textContent = movie.releaseDate;
      label.append(date);
    }
    group.append(label);
  }
  return group;
}

async function loadMovies() {
  try {
    const response = await fetch("/api/movies");
    if (!response.ok) throw new Error();
    const { nowShowing = [], comingSoon = [] } = await response.json();
    movieOptions.replaceChildren(
      ...(nowShowing.length ? [movieGroup("Now showing", nowShowing)] : []),
      ...(comingSoon.length ? [movieGroup("Coming soon", comingSoon)] : []),
    );
  } catch {
    movieOptions.textContent = "Could not load the movie list. Refresh to try again.";
  }
}

function selectedMovies() {
  return [...movieOptions.querySelectorAll("input[name=movies]:checked")].map((box) => box.value);
}

function setSignupMessage(message, type = "") {
  signupResult.textContent = message;
  signupResult.className = `signup-result${type ? ` ${type}` : ""}`;
}

function loadTurnstile() {
  if (window.turnstile) return Promise.resolve();
  return new Promise((resolve, reject) => {
    window.onTurnstileLoaded = resolve;
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=onTurnstileLoaded";
    script.async = true;
    script.defer = true;
    script.onerror = () => reject(new Error("Could not load the anti-spam check."));
    document.head.append(script);
  });
}

async function setupSignup() {
  try {
    const response = await fetch("/api/signup-config", { cache: "no-store" });
    if (!response.ok) throw new Error("Could not load signup settings.");
    const config = await response.json();
    if (!config.available || !config.siteKey) {
      setSignupMessage("Public signup is not configured yet.");
      return;
    }

    await loadTurnstile();
    turnstileWidgetId = window.turnstile.render(turnstileContainer, {
      sitekey: config.siteKey,
      callback: (token) => {
        turnstileToken = token;
        setSignupMessage("Anti-spam check complete.");
      },
      "expired-callback": () => {
        turnstileToken = "";
        setSignupMessage("Verification expired. Complete the check again.");
      },
      "error-callback": () => {
        turnstileToken = "";
        setSignupMessage("Anti-spam check failed to load. Refresh and try again.", "error");
      },
    });
    manageWidgetId = window.turnstile.render(manageTurnstile, {
      sitekey: config.siteKey,
      callback: (token) => {
        manageToken = token;
      },
      "expired-callback": () => {
        manageToken = "";
      },
      "error-callback": () => {
        manageToken = "";
        setManageMessage("Anti-spam check failed to load. Refresh and try again.", "error");
      },
    });
    signupButton.disabled = false;
    manageButton.disabled = false;
    setSignupMessage("Confirm your email to activate alerts.");
  } catch (error) {
    setSignupMessage(error.message || "Signup is temporarily unavailable.", "error");
  }
}

function formatDhakaTime(value) {
  if (!value) return "Not checked yet";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Invalid check time";
  return new Intl.DateTimeFormat("en-BD", {
    timeZone: "Asia/Dhaka",
    dateStyle: "medium",
    timeStyle: "medium",
  }).format(date);
}

function setMonitorStatus(outcome, checkedAt) {
  statusIndicator.className = "status-indicator";
  if (outcome === "error") {
    statusIndicator.classList.add("status-error");
    statusTitle.textContent = "Latest check failed";
    return;
  }
  if (outcome === "starting" || !checkedAt) {
    statusIndicator.classList.add("status-waiting");
    statusTitle.textContent = "Waiting for first check";
    return;
  }

  const age = Date.now() - new Date(checkedAt).getTime();
  if (!Number.isFinite(age) || age > 7 * 60 * 1000) {
    statusIndicator.classList.add("status-error");
    statusTitle.textContent = "Check looks delayed";
    return;
  }
  statusIndicator.classList.add("status-ok");
  statusTitle.textContent = "Monitoring is active";
}

function renderShows(data) {
  showList.replaceChildren();
  const shows = Array.isArray(data.shows) ? data.shows : [];
  if (shows.length === 0) {
    showsSection.hidden = true;
    return;
  }

  for (const show of shows) {
    let bookingUrl;
    try {
      bookingUrl = new URL(show.bookingUrl);
    } catch {
      continue;
    }
    if (bookingUrl.protocol !== "https:" || bookingUrl.hostname !== "starcineplex.com") {
      continue;
    }

    const card = document.createElement("article");
    card.className = "show-card";

    const details = document.createElement("div");
    details.className = "show-details";

    const venue = document.createElement("strong");
    venue.textContent = show.venue || "Star Cineplex";

    const time = document.createElement("span");
    time.textContent = `${show.date} · ${show.time} · ${show.onlineSeats} online seats`;

    const link = document.createElement("a");
    link.className = "seat-link";
    link.href = bookingUrl.toString();
    link.target = "_blank";
    link.rel = "noreferrer";
    link.textContent = "Choose seats ↗";

    details.append(venue, time);
    card.append(details, link);
    showList.append(card);
  }

  showsSection.hidden = showList.childElementCount === 0;
}

async function updateDashboard() {
  try {
    const response = await fetch("/api/status", {
      cache: "no-store",
      headers: { accept: "application/json" },
    });
    if (!response.ok) throw new Error(`Status request returned ${response.status}`);
    const data = await response.json();

    setMonitorStatus(data.outcome, data.checkedAt);
    statusMessage.textContent = data.message || "No status message from the watcher.";
    lastCheck.textContent = formatDhakaTime(data.checkedAt);
    showCount.textContent = Number.isInteger(data.availableCount)
      ? String(data.availableCount)
      : "—";
    renderShows(data);
  } catch {
    statusIndicator.className = "status-indicator status-error";
    statusTitle.textContent = "Can't reach the watcher";
    statusMessage.textContent = "Check the Worker deployment and Cloudflare logs.";
    lastCheck.textContent = "Status unavailable";
    showCount.textContent = "—";
    showsSection.hidden = true;
  }
}

testForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  testResult.textContent = "";
  testResult.className = "test-result";
  testButton.disabled = true;
  testButton.textContent = "Sending…";

  try {
    const response = await fetch("/test-alert", {
      method: "POST",
      headers: { authorization: `Bearer ${testSecret.value}` },
    });
    if (response.status === 401) {
      throw new Error("That test key was not accepted.");
    }
    const responseText = await response.text();
    let result;
    try {
      result = JSON.parse(responseText);
    } catch {
      throw new Error(`Test endpoint returned an invalid response (${response.status}).`);
    }
    if (!response.ok || !result.ok) {
      throw new Error(result.error || "Notification test failed.");
    }
    testResult.textContent = result.message || "Test alert sent. Check Telegram.";
    testResult.classList.add("success");
  } catch (error) {
    testResult.textContent = error.message || "Could not send the test alert.";
    testResult.classList.add("error");
  } finally {
    testSecret.value = "";
    testButton.disabled = false;
    testButton.textContent = "Send test alert";
  }
});

signupForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!turnstileToken) {
    setSignupMessage("Complete the anti-spam check first.", "error");
    return;
  }
  const movies = selectedMovies();
  if (movies.length === 0) {
    setSignupMessage("Choose at least one movie to watch.", "error");
    return;
  }

  signupButton.disabled = true;
  signupButton.textContent = "Submitting…";
  setSignupMessage("");
  try {
    const response = await fetch("/api/subscribe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: signupEmail.value,
        movies,
        seats: Number(signupSeats.value),
        turnstileToken,
      }),
    });
    const result = await response.json();
    if (!response.ok || !result.ok) {
      throw new Error(result.error || "Could not start the subscription.");
    }
    signupEmail.value = "";
    setSignupMessage(result.message, "success");
  } catch (error) {
    setSignupMessage(error.message || "Could not start the subscription.", "error");
  } finally {
    turnstileToken = "";
    if (turnstileWidgetId !== undefined) window.turnstile.reset(turnstileWidgetId);
    signupButton.disabled = turnstileWidgetId === undefined;
    signupButton.textContent = "Subscribe";
  }
});

manageForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!manageToken) {
    setManageMessage("Complete the anti-spam check first.", "error");
    return;
  }
  manageButton.disabled = true;
  setManageMessage("Sending…");
  try {
    const response = await fetch("/api/manage-link", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: manageEmail.value, turnstileToken: manageToken }),
    });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.error || "Could not send the link.");
    manageEmail.value = "";
    setManageMessage(result.message, "success");
  } catch (error) {
    setManageMessage(error.message || "Could not send the link.", "error");
  } finally {
    manageToken = "";
    if (manageWidgetId !== undefined) window.turnstile.reset(manageWidgetId);
    manageButton.disabled = manageWidgetId === undefined;
  }
});

loadMovies();
setupSignup();
updateDashboard();
window.setInterval(updateDashboard, 30_000);
