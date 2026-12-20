// Shared poster-card movie picker used by the signup form and the manage page.
(function () {
  const FILTERS = [
    { key: "all", label: "All movies" },
    { key: "now-showing", label: "Now showing" },
    { key: "coming-soon", label: "Coming soon" },
    { key: "selected", label: "Selected" },
  ];

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function formatDate(value) {
    const date = new Date(`${value}T00:00:00Z`);
    if (Number.isNaN(date.getTime())) return value;
    return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  }

  function formatRuntime(minutes) {
    if (!minutes) return "";
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return hours ? `${hours}h${rest ? ` ${rest}m` : ""}` : `${rest}m`;
  }

  function initials(title) {
    return title
      .split(/\s+/)
      .filter((word) => /^[\p{L}\p{N}]/u.test(word))
      .slice(0, 2)
      .map((word) => word[0].toUpperCase())
      .join("");
  }

  function card(movie, checked, onToggle) {
    const label = el("label", "pick-card");
    label.dataset.status = movie.status;
    label.dataset.search = `${movie.title} ${(movie.genres || []).join(" ")}`.toLowerCase();

    const box = el("input", "visually-hidden");
    box.type = "checkbox";
    box.name = "movies";
    box.value = movie.slug;
    box.checked = checked;
    box.addEventListener("change", onToggle);

    const poster = el("span", "pick-poster");
    const fallback = el("span", "pick-fallback", initials(movie.title) || "✦");
    fallback.setAttribute("aria-hidden", "true");
    poster.append(fallback);
    if (movie.posterUrl) {
      const img = el("img");
      img.src = movie.posterUrl;
      img.alt = "";
      img.loading = "lazy";
      img.decoding = "async";
      img.referrerPolicy = "no-referrer";
      img.addEventListener("error", () => img.remove());
      poster.append(img);
    }
    const badgeText = movie.status === "now-showing"
      ? "Now showing"
      : movie.status === "coming-soon" ? "Coming soon" : "Not listed";
    poster.append(el("span", `pick-badge pick-badge-${movie.status || "other"}`, badgeText));
    const check = el("span", "pick-check", "✓");
    check.setAttribute("aria-hidden", "true");
    poster.append(check);

    const info = el("span", "pick-info");
    info.append(el("strong", "pick-title", movie.title));
    const meta = [
      (movie.genres || []).map((genre) => genre.replace(/^\w/, (c) => c.toUpperCase())).join(" · "),
      formatRuntime(movie.durationMinutes),
      movie.certificate,
    ].filter(Boolean).join("  ·  ");
    if (meta) info.append(el("small", "pick-meta", meta));
    if (movie.status === "coming-soon" && movie.releaseDate) {
      info.append(el("small", "pick-date", `Releases ${formatDate(movie.releaseDate)}`));
    } else if (movie.formats?.length) {
      info.append(el("small", "pick-date", movie.formats.join(" / ")));
    }
    const action = el("span", "pick-action");
    action.setAttribute("aria-hidden", "true");
    info.append(action);

    label.append(box, poster, info);
    return label;
  }

  // root: an empty element. Returns { setMovies, selected }.
  function createMoviePicker(root, { emptyText = "Choose at least one movie." } = {}) {
    root.classList.add("picker");
    root.replaceChildren();

    const toolbar = el("div", "picker-toolbar");
    const tabs = el("div", "picker-tabs");
    tabs.setAttribute("role", "group");
    tabs.setAttribute("aria-label", "Filter movies");
    const search = el("input", "picker-search");
    search.type = "search";
    search.placeholder = "Search movies or genres";
    search.setAttribute("aria-label", "Search movies");
    toolbar.append(tabs, search);

    const summary = el("div", "picker-summary");
    const count = el("span", "picker-count");
    count.setAttribute("aria-live", "polite");
    const clear = el("button", "picker-clear", "Clear selection");
    clear.type = "button";
    summary.append(count, clear);

    const grid = el("div", "picker-grid");
    const empty = el("p", "picker-empty", "No movies match.");
    empty.hidden = true;
    const loading = el("p", "picker-empty", "Loading the Star Cineplex movie list…");
    grid.append(loading);

    root.append(toolbar, summary, grid, empty);

    let filter = "all";
    const tabButtons = new Map();

    function boxes() {
      return [...grid.querySelectorAll("input[name=movies]")];
    }

    function applyFilter() {
      const term = search.value.trim().toLowerCase();
      let visible = 0;
      for (const cardNode of grid.querySelectorAll(".pick-card")) {
        const checked = cardNode.querySelector("input").checked;
        const show =
          (filter === "all" ||
            (filter === "selected" ? checked : cardNode.dataset.status === filter)) &&
          (!term || cardNode.dataset.search.includes(term));
        cardNode.hidden = !show;
        if (show) visible += 1;
      }
      empty.hidden = visible > 0 || boxes().length === 0;
    }

    function updateCounts() {
      const selected = boxes().filter((box) => box.checked).length;
      count.textContent = selected === 0
        ? emptyText
        : `${selected} movie${selected === 1 ? "" : "s"} selected`;
      count.classList.toggle("picker-count-none", selected === 0);
      clear.hidden = selected === 0;
      const totals = { all: 0, "now-showing": 0, "coming-soon": 0, selected };
      for (const cardNode of grid.querySelectorAll(".pick-card")) {
        totals.all += 1;
        if (totals[cardNode.dataset.status] !== undefined) totals[cardNode.dataset.status] += 1;
      }
      for (const [key, button] of tabButtons) {
        button.querySelector(".picker-tab-count").textContent = String(totals[key] ?? 0);
      }
    }

    for (const { key, label } of FILTERS) {
      const button = el("button", "picker-tab");
      button.type = "button";
      button.append(el("span", "", label), el("span", "picker-tab-count", "0"));
      button.setAttribute("aria-pressed", String(key === filter));
      button.addEventListener("click", () => {
        filter = key;
        for (const [otherKey, other] of tabButtons) {
          other.setAttribute("aria-pressed", String(otherKey === key));
        }
        applyFilter();
      });
      tabButtons.set(key, button);
      tabs.append(button);
    }
    search.addEventListener("input", applyFilter);
    clear.addEventListener("click", () => {
      for (const box of boxes()) box.checked = false;
      updateCounts();
      applyFilter();
    });

    function onToggle() {
      updateCounts();
      if (filter === "selected") applyFilter();
    }

    return {
      setMovies(catalogue, selected = []) {
        const listed = [...(catalogue.nowShowing || []), ...(catalogue.comingSoon || [])];
        const listedSlugs = new Set(listed.map(({ slug }) => slug));
        const unlisted = selected
          .filter((slug) => !listedSlugs.has(slug))
          .map((slug) => ({ slug, title: slug, status: "other" }));
        grid.replaceChildren(
          ...[...listed, ...unlisted].map((movie) => card(movie, selected.includes(movie.slug), onToggle)),
        );
        updateCounts();
        applyFilter();
      },
      showError(message) {
        grid.replaceChildren(el("p", "picker-empty", message));
      },
      selected() {
        return boxes().filter((box) => box.checked).map((box) => box.value);
      },
    };
  }

  window.createMoviePicker = createMoviePicker;
})();
