/**
 * CraftersMC Bazaar Flip Dashboard - Client Application (Cloudflare Pages Target)
 * Strict DOM API rendering (zero innerHTML for untrusted data), password gate handling,
 * and continuous rotation telemetry.
 */

(function () {
  "use strict";

  // Application State
  const state = {
    authenticated: false,
    items: [],
    favorites: new Set(),
    selectedItem: null,
    lookbackWindow: "1h",
    sortBy: "profit",
    sortDir: "desc",
    searchQuery: "",
    minProfit: null,
    minVolume: null,
    budgetCap: null,
    favoritesOnly: false,
    stale: false,
    lastRefreshAt: null,
    etag: null,
    statusPollId: null,
    marketPollId: null,
    chartInstance: null,
    theme: "dark",
    catalogSize: 0,
    estimatedCycleSeconds: 0,
    itemsPerTick: 2,
    warmup: false,
  };

  // DOM Elements
  const el = {
    // Auth & Overlays
    loginOverlay: document.getElementById("loginOverlay"),
    loginForm: document.getElementById("loginForm"),
    passwordInput: document.getElementById("passwordInput"),
    loginError: document.getElementById("loginError"),
    loginSubmitBtn: document.getElementById("loginSubmitBtn"),
    logoutBtn: document.getElementById("logoutBtn"),

    // Banners
    serviceErrorBanner: document.getElementById("serviceErrorBanner"),
    serviceErrorTitle: document.getElementById("serviceErrorTitle"),
    serviceErrorMessage: document.getElementById("serviceErrorMessage"),
    staleNoticeBanner: document.getElementById("staleNoticeBanner"),
    staleMessage: document.getElementById("staleMessage"),

    // App Bar & Status
    appSubtitle: document.getElementById("appSubtitle"),
    themeToggleBtn: document.getElementById("themeToggleBtn"),
    themeIcon: document.getElementById("themeIcon"),
    statusDot: document.getElementById("statusDot"),
    statusText: document.getElementById("statusText"),
    queueProgressDisplay: document.getElementById("queueProgressDisplay"),
    cycleEstimateDisplay: document.getElementById("cycleEstimateDisplay"),
    itemCountDisplay: document.getElementById("itemCountDisplay"),

    // Controls
    searchInput: document.getElementById("searchInput"),
    clearSearchBtn: document.getElementById("clearSearchBtn"),
    lookbackSelect: document.getElementById("lookbackSelect"),
    sortSelect: document.getElementById("sortSelect"),
    sortDirBtn: document.getElementById("sortDirBtn"),
    sortDirIcon: document.getElementById("sortDirIcon"),
    minProfitInput: document.getElementById("minProfitInput"),
    minVolumeInput: document.getElementById("minVolumeInput"),
    budgetCapInput: document.getElementById("budgetCapInput"),
    favoritesOnlyCheckbox: document.getElementById("favoritesOnlyCheckbox"),
    favCount: document.getElementById("favCount"),
    resetFiltersBtn: document.getElementById("resetFiltersBtn"),
    emptyResetBtn: document.getElementById("emptyResetBtn"),
    catalogInput: document.getElementById("catalogInput"),
    catalogDatalist: document.getElementById("catalogDatalist"),
    addCatalogFavBtn: document.getElementById("addCatalogFavBtn"),

    // Containers & Indicators
    loadingIndicator: document.getElementById("loadingIndicator"),
    emptyIndicator: document.getElementById("emptyIndicator"),
    tableContainer: document.getElementById("tableContainer"),
    marketTableBody: document.getElementById("marketTableBody"),
    cardsContainer: document.getElementById("cardsContainer"),
    lookbackLabels: document.querySelectorAll(".lookback-label"),

    // Modal elements
    detailModalBackdrop: document.getElementById("detailModalBackdrop"),
    modalItemTitle: document.getElementById("modalItemTitle"),
    modalItemId: document.getElementById("modalItemId"),
    modalStaleBadge: document.getElementById("modalStaleBadge"),
    closeModalBtn: document.getElementById("closeModalBtn"),
    modalDoneBtn: document.getElementById("modalDoneBtn"),
    modalFavoriteBtn: document.getElementById("modalFavoriteBtn"),
    modalBuyPrice: document.getElementById("modalBuyPrice"),
    modalBuyQty: document.getElementById("modalBuyQty"),
    modalSellPrice: document.getElementById("modalSellPrice"),
    modalSellQty: document.getElementById("modalSellQty"),
    modalSpread: document.getElementById("modalSpread"),
    modalTax: document.getElementById("modalTax"),
    modalNetProfit: document.getElementById("modalNetProfit"),
    modalRoi: document.getElementById("modalRoi"),
    modalBuyVolume: document.getElementById("modalBuyVolume"),
    modalSellVolume: document.getElementById("modalSellVolume"),
    modalBudgetRequired: document.getElementById("modalBudgetRequired"),
    modalCandidateQty: document.getElementById("modalCandidateQty"),
    modalLastFetch: document.getElementById("modalLastFetch"),
    itemHistoryChart: document.getElementById("itemHistoryChart"),
  };

  let fullCatalog = [];

  // -------------------------------------------------------------------------
  // Initialization & Auth Flow
  // -------------------------------------------------------------------------

  async function init() {
    loadTheme();
    bindEvents();

    const ok = await checkSession();
    if (ok) {
      onAuthenticated();
    } else {
      showLoginOverlay(true);
    }
  }

  async function checkSession() {
    try {
      const res = await fetch("/api/session");
      if (res.status === 200) {
        const body = await res.json();
        return body.authenticated === true;
      }
      return false;
    } catch {
      return false;
    }
  }

  function showLoginOverlay(show) {
    if (show) {
      el.loginOverlay.classList.remove("is-hidden");
      el.passwordInput.focus();
    } else {
      el.loginOverlay.classList.add("is-hidden");
      el.loginError.classList.add("is-hidden");
      el.loginError.textContent = "";
      el.passwordInput.value = "";
    }
  }

  async function handleLoginSubmit(e) {
    e.preventDefault();
    const password = el.passwordInput.value.trim();
    if (!password) return;

    el.loginSubmitBtn.disabled = true;
    el.loginSubmitBtn.textContent = "Verifying...";
    el.loginError.classList.add("is-hidden");

    try {
      const res = await fetch("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });

      if (res.ok) {
        showLoginOverlay(false);
        onAuthenticated();
      } else if (res.status === 429) {
        el.loginError.textContent = "Too many failed attempts. Please wait before retrying.";
        el.loginError.classList.remove("is-hidden");
      } else if (res.status === 401) {
        el.loginError.textContent = "Invalid password. Access denied.";
        el.loginError.classList.remove("is-hidden");
      } else if (res.status === 503) {
        el.loginError.textContent = "Login is unavailable: server is missing SITE_PASSWORD or SESSION_SECRET.";
        el.loginError.classList.remove("is-hidden");
      } else if (res.status === 502) {
        el.loginError.textContent = "Backend unreachable (service binding problem).";
        el.loginError.classList.remove("is-hidden");
      } else {
        el.loginError.textContent = `Unexpected response (HTTP ${res.status}).`;
        el.loginError.classList.remove("is-hidden");
      }
    } catch (err) {
      el.loginError.textContent = "Unable to reach server. Try again shortly.";
      el.loginError.classList.remove("is-hidden");
    } finally {
      el.loginSubmitBtn.disabled = false;
      el.loginSubmitBtn.textContent = "Unlock Dashboard";
    }
  }

  async function handleLogout() {
    try {
      await fetch("/api/logout", { method: "POST" });
    } catch {
      // Ignore network errors on logout
    }
    stopPolling();
    state.authenticated = false;
    showLoginOverlay(true);
  }

  function handleUnauthorized() {
    stopPolling();
    state.authenticated = false;
    showLoginOverlay(true);
  }

  async function onAuthenticated() {
    state.authenticated = true;
    startPolling();
    await syncFavoritesWithBackend();
    await loadCatalog();
    await pollStatus();
    await fetchMarketData();
  }

  // -------------------------------------------------------------------------
  // Polling Lifecycle & Visibility (Plan §12: 60s status, 5m market w/ ETag)
  // -------------------------------------------------------------------------

  function startPolling() {
    stopPolling();

    // /api/status every 60s
    state.statusPollId = setInterval(pollStatus, 60000);

    // /api/market every 5 minutes (300,000 ms) with ETag
    state.marketPollId = setInterval(fetchMarketData, 300000);

    document.removeEventListener("visibilitychange", handleVisibilityChange);
    document.addEventListener("visibilitychange", handleVisibilityChange);
  }

  function stopPolling() {
    if (state.statusPollId) {
      clearInterval(state.statusPollId);
      state.statusPollId = null;
    }
    if (state.marketPollId) {
      clearInterval(state.marketPollId);
      state.marketPollId = null;
    }
  }

  function handleVisibilityChange() {
    if (!state.authenticated) return;
    if (document.hidden) {
      stopPolling();
    } else {
      // On becoming visible: immediate fetch once, then resume intervals
      pollStatus();
      fetchMarketData();
      startPolling();
    }
  }

  // -------------------------------------------------------------------------
  // Catalog & Favorites
  // -------------------------------------------------------------------------

  async function loadCatalog() {
    try {
      const res = await fetch("/api/items/catalog");
      if (res.status === 401) return handleUnauthorized();
      if (!res.ok) return;
      const data = await res.json();
      fullCatalog = data.catalog || [];

      if (el.catalogDatalist) {
        el.catalogDatalist.textContent = "";
        fullCatalog.forEach((item) => {
          const opt = document.createElement("option");
          opt.value = item.itemId;
          const age = item.lastUpdated ? formatRelativeTime(item.lastUpdated) : "Never fetched";
          opt.textContent = `${item.displayName} (${item.itemId}) — ${age}`;
          el.catalogDatalist.appendChild(opt);
        });
      }
    } catch (e) {
      console.warn("Could not load full catalog:", e);
    }
  }

  async function syncFavoritesWithBackend() {
    try {
      const res = await fetch("/api/favorites");
      if (res.status === 401) return handleUnauthorized();
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.favorites)) {
          state.favorites = new Set(data.favorites);
          localStorage.setItem("craftersmc_favorites", JSON.stringify(data.favorites));
        }
      }
    } catch (e) {
      loadFavoritesLocal();
    }
    updateFavoritesCount();
  }

  function loadFavoritesLocal() {
    try {
      const stored = localStorage.getItem("craftersmc_favorites");
      if (stored) {
        state.favorites = new Set(JSON.parse(stored));
      }
    } catch (e) {
      console.warn("Could not parse favorites from localStorage", e);
    }
  }

  function saveFavorites() {
    try {
      localStorage.setItem("craftersmc_favorites", JSON.stringify(Array.from(state.favorites)));
    } catch (e) {
      console.warn("Could not save favorites to localStorage", e);
    }
    updateFavoritesCount();
  }

  function updateFavoritesCount() {
    if (el.favCount) {
      el.favCount.textContent = String(state.favorites.size);
    }
  }

  async function toggleFavorite(itemId, event) {
    if (event) event.stopPropagation();
    const isNowFav = !state.favorites.has(itemId);
    if (isNowFav) {
      state.favorites.add(itemId);
    } else {
      state.favorites.delete(itemId);
    }
    saveFavorites();
    render();
    if (state.selectedItem && state.selectedItem.itemId === itemId) {
      updateModalFavoriteButton(itemId);
    }

    try {
      const res = await fetch("/api/favorites", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ itemId: itemId, isFavorite: isNowFav }),
      });
      if (res.status === 401) {
        handleUnauthorized();
      } else if (!res.ok) {
        if (isNowFav) state.favorites.delete(itemId); else state.favorites.add(itemId);
        saveFavorites();
        render();
      }
    } catch (e) {
      console.warn("Could not sync favorite to server", e);
      if (isNowFav) state.favorites.delete(itemId); else state.favorites.add(itemId);
      saveFavorites();
      render();
    }
  }

  // -------------------------------------------------------------------------
  // Market Data & Status API
  // -------------------------------------------------------------------------

  async function fetchMarketData() {
    if (!state.authenticated) return;
    try {
      const params = new URLSearchParams();
      if (state.searchQuery) params.set("search", state.searchQuery);
      if (state.sortBy) params.set("sort_by", state.sortBy);
      if (state.sortDir) params.set("sort_dir", state.sortDir);
      if (state.minProfit !== null) params.set("min_profit", String(state.minProfit));
      if (state.minVolume !== null) params.set("min_volume", String(state.minVolume));
      if (state.budgetCap !== null) params.set("budget_cap", String(state.budgetCap));
      if (state.favoritesOnly) {
        params.set("favorites_only", "true");
        params.set("favorites", Array.from(state.favorites).join(","));
      }
      params.set("lookback_window", state.lookbackWindow);

      const headers = { Accept: "application/json" };
      if (state.etag) {
        headers["If-None-Match"] = state.etag;
      }

      const response = await fetch(`/api/market?${params.toString()}`, { headers });

      if (response.status === 401) {
        handleUnauthorized();
        return;
      }

      if (response.status === 304) {
        updateStatusDisplay(false);
        return;
      }

      if (response.status === 502) {
        showServiceError(true, "Backend Service Error", "Backend Worker is currently unreachable.");
        return;
      }

      if (!response.ok) {
        throw new Error(`Server returned HTTP ${response.status}`);
      }

      showServiceError(false);

      const etagHeader = response.headers.get("ETag");
      if (etagHeader) state.etag = etagHeader;

      const data = await response.json();
      state.items = data.items || [];
      state.stale = !!data.stale;
      state.lastRefreshAt = data.lastRefreshAt;

      updateStatusDisplay(false);
      render();
    } catch (err) {
      console.error("Error fetching market data:", err);
      updateStatusDisplay(true, err.message);
    }
  }

  async function pollStatus() {
    if (!state.authenticated) return;
    try {
      const res = await fetch("/api/status");
      if (res.status === 401) {
        handleUnauthorized();
        return;
      }
      if (res.status === 502) {
        showServiceError(true, "Backend Unavailable", "Could not reach Worker backend.");
        return;
      }
      if (!res.ok) return;

      const s = await res.json();

      // Check upstream authentication failure banner
      if (s.upstreamAuthFailed) {
        showServiceError(true, "Upstream Credential Error", "CraftersMC API key is invalid or rejected upstream.");
      } else {
        showServiceError(false);
      }

      state.warmup = !!s.warmup;
      state.catalogSize = s.catalogSize || (s.queueProgress ? s.queueProgress.total : 0);
      state.itemsPerTick = s.itemsPerTick || 2;
      state.estimatedCycleSeconds = s.estimatedCycleSeconds || 0;

      // Plan §12: Queue chip denominator comes from /api/status.
      // During warm-up: "Loading prices: X/N". Afterwards: "Rotating through N items, full cycle about X"
      if (el.queueProgressDisplay) {
        if (s.warmup && s.queueProgress) {
          el.queueProgressDisplay.textContent = `Warming up: ${s.queueProgress.completed}/${s.queueProgress.total}`;
        } else if (state.catalogSize > 0) {
          el.queueProgressDisplay.textContent = `Continuous (${state.catalogSize} items)`;
        } else {
          el.queueProgressDisplay.textContent = "Standby";
        }
      }

      if (el.cycleEstimateDisplay) {
        if (state.estimatedCycleSeconds > 0) {
          const mins = Math.round(state.estimatedCycleSeconds / 60);
          const hrs = (state.estimatedCycleSeconds / 3600).toFixed(1);
          el.cycleEstimateDisplay.textContent = mins >= 60 ? `~${hrs}h (${state.itemsPerTick}/min)` : `~${mins}m (${state.itemsPerTick}/min)`;
        } else {
          el.cycleEstimateDisplay.textContent = `${state.itemsPerTick} items / min`;
        }
      }

      if (el.appSubtitle && state.estimatedCycleSeconds > 0) {
        const hrs = (state.estimatedCycleSeconds / 3600).toFixed(1);
        el.appSubtitle.textContent = `Continuous Rotation (~${hrs}h cycle, favorites prioritized)`;
      }

      if (s.warmup) {
        fetchMarketData();
      }
    } catch (e) {
      console.warn("Status poll error:", e);
    }
  }

  function showServiceError(show, title = "", msg = "") {
    if (!el.serviceErrorBanner) return;
    if (show) {
      el.serviceErrorBanner.classList.remove("is-hidden");
      if (el.serviceErrorTitle && title) el.serviceErrorTitle.textContent = title;
      if (el.serviceErrorMessage && msg) el.serviceErrorMessage.textContent = msg;
    } else {
      el.serviceErrorBanner.classList.add("is-hidden");
    }
  }

  function updateStatusDisplay(isError = false, errorMessage = "") {
    el.loadingIndicator.classList.add("is-hidden");

    if (isError) {
      el.statusDot.className = "status-indicator error";
      el.statusText.textContent = `Error: ${errorMessage || "Offline"}`;
      el.staleNoticeBanner.classList.remove("is-hidden");
      el.staleMessage.textContent = "Could not contact backend. Retaining preserved state.";
      return;
    }

    if (state.stale) {
      el.statusDot.className = "status-indicator stale";
      el.statusText.textContent = "Data Stale";
      el.staleNoticeBanner.classList.remove("is-hidden");
      el.staleMessage.textContent = "Some item prices are older than normal rotation window.";
    } else {
      el.statusDot.className = "status-indicator";
      el.statusText.textContent = state.warmup ? "Warming up..." : "Live & Synchronized";
      el.staleNoticeBanner.classList.add("is-hidden");
    }

    el.itemCountDisplay.textContent = String(state.items.length);
    el.lookbackLabels.forEach((label) => {
      label.textContent = state.lookbackWindow;
    });
  }

  // -------------------------------------------------------------------------
  // Rendering - Strictly DOM textContent (Plan §12.6, no innerHTML on untrusted data)
  // -------------------------------------------------------------------------

  function formatCoin(num) {
    if (num === null || num === undefined) return "-";
    return Number(num).toLocaleString(undefined, {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    });
  }

  function formatInt(num) {
    if (num === null || num === undefined) return "-";
    return Number(num).toLocaleString();
  }

  function formatRelativeTime(isoString) {
    if (!isoString) return "Never";
    const diffMs = Date.now() - new Date(isoString).getTime();
    if (isNaN(diffMs) || diffMs < 0) return "Now";
    const diffSec = Math.floor(diffMs / 1000);
    if (diffSec < 60) return `${diffSec}s ago`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    return `${Math.floor(diffHr / 24)}d ago`;
  }

  function render() {
    if (state.items.length === 0) {
      el.tableContainer.classList.add("is-hidden");
      el.cardsContainer.classList.add("is-hidden");
      el.emptyIndicator.classList.remove("is-hidden");
      return;
    }

    el.emptyIndicator.classList.add("is-hidden");
    el.tableContainer.classList.remove("is-hidden");
    el.cardsContainer.classList.remove("is-hidden");

    renderTable();
    renderCards();
  }

  function createPriceDiffElement(priceChange, priceChangePercent, showPercent = true) {
    const span = document.createElement("span");
    if (priceChange === null || priceChange === undefined) {
      span.className = "diff-neutral";
      span.textContent = "-";
      return span;
    }

    const hasPct = priceChangePercent !== null && priceChangePercent !== undefined;
    const pctStr = hasPct ? ` (${priceChangePercent > 0 ? "+" : ""}${priceChangePercent}%)` : "";

    if (priceChange > 0) {
      span.className = "diff-positive";
      span.textContent = `+${formatCoin(priceChange)}${showPercent ? pctStr : ""}`;
    } else if (priceChange < 0) {
      span.className = "diff-negative";
      span.textContent = `${formatCoin(priceChange)}${showPercent ? pctStr : ""}`;
    } else {
      span.className = "diff-neutral";
      span.textContent = showPercent ? "0.0 (0%)" : "0.0";
    }
    return span;
  }

  function renderTable() {
    el.marketTableBody.textContent = "";
    const fragment = document.createDocumentFragment();

    state.items.forEach((item) => {
      const tr = document.createElement("tr");
      tr.addEventListener("click", () => openDetailModal(item.itemId));

      const isFav = state.favorites.has(item.itemId);

      // Star cell
      const tdFav = document.createElement("td");
      tdFav.className = "col-fav";
      const starBtn = document.createElement("button");
      starBtn.className = `star-btn ${isFav ? "active" : ""}`;
      starBtn.setAttribute("aria-label", "Toggle favorite");
      starBtn.setAttribute("title", isFav ? "Remove from watchlist" : "Add to watchlist");
      starBtn.textContent = isFav ? "★" : "☆";
      starBtn.addEventListener("click", (e) => toggleFavorite(item.itemId, e));
      tdFav.appendChild(starBtn);
      tr.appendChild(tdFav);

      // Item Cell (textContent safely applied)
      const tdItem = document.createElement("td");
      tdItem.className = "col-item";
      const itemCell = document.createElement("div");
      itemCell.className = "item-cell";
      const itemName = document.createElement("span");
      itemName.className = "item-name";
      itemName.textContent = item.displayName || item.itemId;
      const itemIdSub = document.createElement("span");
      itemIdSub.className = "item-id-sub";
      itemIdSub.textContent = item.itemId;
      itemCell.appendChild(itemName);
      itemCell.appendChild(itemIdSub);
      tdItem.appendChild(itemCell);
      tr.appendChild(tdItem);

      // Best Buy Order
      const tdBuy = document.createElement("td");
      tdBuy.className = "col-price num-cell";
      tdBuy.textContent = formatCoin(item.buyOrderPrice);
      tr.appendChild(tdBuy);

      // Best Sell Offer
      const tdSell = document.createElement("td");
      tdSell.className = "col-price num-cell";
      tdSell.textContent = formatCoin(item.sellOfferPrice);
      tr.appendChild(tdSell);

      // Spread
      const tdSpread = document.createElement("td");
      tdSpread.className = "col-price num-cell";
      tdSpread.textContent = formatCoin(item.spread);
      tr.appendChild(tdSpread);

      // Profit
      const tdProfit = document.createElement("td");
      tdProfit.className = "col-profit";
      const profitBadge = document.createElement("span");
      profitBadge.className = "profit-badge";
      profitBadge.textContent = formatCoin(item.profitPerFlip);
      tdProfit.appendChild(profitBadge);
      tr.appendChild(tdProfit);

      // ROI
      const tdRoi = document.createElement("td");
      tdRoi.className = "col-roi";
      const roiBadge = document.createElement("span");
      roiBadge.className = "roi-badge";
      roiBadge.textContent = item.roiPercent !== null ? `${item.roiPercent}%` : "-";
      tdRoi.appendChild(roiBadge);
      tr.appendChild(tdRoi);

      // Price Change
      const tdChange = document.createElement("td");
      tdChange.className = "col-change num-cell";
      tdChange.appendChild(createPriceDiffElement(item.priceChange, item.priceChangePercent, true));
      tr.appendChild(tdChange);

      // Volume
      const tdVol = document.createElement("td");
      tdVol.className = "col-volume num-cell";
      tdVol.textContent = `${formatInt(item.buyVolume)} / ${formatInt(item.sellVolume)}`;
      tr.appendChild(tdVol);

      // Last Updated
      const tdUpdated = document.createElement("td");
      tdUpdated.className = "col-updated num-cell";
      tdUpdated.setAttribute("title", item.lastUpdated || "");
      tdUpdated.textContent = formatRelativeTime(item.lastUpdated);
      tr.appendChild(tdUpdated);

      // Inspect Action
      const tdAction = document.createElement("td");
      tdAction.className = "col-action";
      const inspectBtn = document.createElement("button");
      inspectBtn.className = "btn btn-outline btn-sm";
      inspectBtn.textContent = "Inspect";
      tdAction.appendChild(inspectBtn);
      tr.appendChild(tdAction);

      fragment.appendChild(tr);
    });

    el.marketTableBody.appendChild(fragment);
  }

  function renderCards() {
    el.cardsContainer.textContent = "";
    const fragment = document.createDocumentFragment();

    state.items.forEach((item) => {
      const card = document.createElement("div");
      card.className = "market-card";
      card.addEventListener("click", () => openDetailModal(item.itemId));

      const isFav = state.favorites.has(item.itemId);

      // Top row
      const cardTop = document.createElement("div");
      cardTop.className = "card-top";

      const titleGroup = document.createElement("div");
      titleGroup.className = "card-title-group";

      const starBtn = document.createElement("button");
      starBtn.className = `star-btn ${isFav ? "active" : ""}`;
      starBtn.setAttribute("aria-label", "Toggle favorite");
      starBtn.textContent = isFav ? "★" : "☆";
      starBtn.addEventListener("click", (e) => toggleFavorite(item.itemId, e));

      const itemCell = document.createElement("div");
      itemCell.className = "item-cell";
      const itemName = document.createElement("span");
      itemName.className = "item-name";
      itemName.textContent = item.displayName || item.itemId;
      const itemIdSub = document.createElement("span");
      itemIdSub.className = "item-id-sub";
      itemIdSub.textContent = item.itemId;

      itemCell.appendChild(itemName);
      itemCell.appendChild(itemIdSub);
      titleGroup.appendChild(starBtn);
      titleGroup.appendChild(itemCell);

      const profitBadge = document.createElement("span");
      profitBadge.className = "profit-badge";
      const coinStr = formatCoin(item.profitPerFlip);
      if (item.profitPerFlip !== null && item.profitPerFlip > 0) {
        profitBadge.textContent = `+${coinStr}`;
      } else if (item.profitPerFlip !== null && item.profitPerFlip < 0) {
        profitBadge.textContent = coinStr;
        profitBadge.style.color = "var(--loss-color)";
        profitBadge.style.background = "var(--loss-bg)";
      } else {
        profitBadge.textContent = coinStr;
      }

      cardTop.appendChild(titleGroup);
      cardTop.appendChild(profitBadge);
      card.appendChild(cardTop);

      // Card Grid Metrics
      const cardGrid = document.createElement("div");
      cardGrid.className = "card-grid";

      const addMetric = (label, val) => {
        const metric = document.createElement("div");
        metric.className = "card-metric";
        const mLabel = document.createElement("span");
        mLabel.className = "card-metric-label";
        mLabel.textContent = label;
        const mVal = document.createElement("span");
        mVal.className = "card-metric-val";
        mVal.textContent = val;
        metric.appendChild(mLabel);
        metric.appendChild(mVal);
        cardGrid.appendChild(metric);
      };

      addMetric("Buy Order (Bid)", formatCoin(item.buyOrderPrice));
      addMetric("Sell Offer (Ask)", formatCoin(item.sellOfferPrice));
      addMetric("Spread", formatCoin(item.spread));
      addMetric("ROI (%)", item.roiPercent !== null ? `${item.roiPercent}%` : "-");
      card.appendChild(cardGrid);

      // Footer
      const cardFooter = document.createElement("div");
      cardFooter.className = "card-footer";
      const changeWrap = document.createElement("span");
      changeWrap.textContent = `Change (${state.lookbackWindow}): `;
      changeWrap.appendChild(createPriceDiffElement(item.priceChange, item.priceChangePercent, false));
      const volWrap = document.createElement("span");
      volWrap.textContent = `Vol: ${formatInt(item.sellVolume)}`;
      cardFooter.appendChild(changeWrap);
      cardFooter.appendChild(volWrap);
      card.appendChild(cardFooter);

      fragment.appendChild(card);
    });

    el.cardsContainer.appendChild(fragment);
  }

  // -------------------------------------------------------------------------
  // Item Detail Modal & History Chart
  // -------------------------------------------------------------------------

  async function openDetailModal(itemId) {
    el.detailModalBackdrop.classList.remove("is-hidden");
    try {
      const response = await fetch(`/api/items/${encodeURIComponent(itemId)}`);
      if (response.status === 401) {
        handleUnauthorized();
        return;
      }
      if (!response.ok) throw new Error("Item not found");
      const data = await response.json();
      state.selectedItem = data.item;

      el.modalItemTitle.textContent = data.item.displayName || itemId;
      el.modalItemId.textContent = itemId;

      if (data.item.stale) {
        el.modalStaleBadge.classList.remove("is-hidden");
      } else {
        el.modalStaleBadge.classList.add("is-hidden");
      }

      el.modalBuyPrice.textContent = formatCoin(data.item.buyOrderPrice);
      el.modalBuyQty.textContent = data.item.bestBuyQuantity ? `Depth: ${data.item.bestBuyQuantity}` : "Depth: -";

      el.modalSellPrice.textContent = formatCoin(data.item.sellOfferPrice);
      el.modalSellQty.textContent = data.item.bestSellQuantity ? `Depth: ${data.item.bestSellQuantity}` : "Depth: -";

      el.modalSpread.textContent = formatCoin(data.item.spread);
      el.modalTax.textContent = formatCoin(data.item.taxAmount);
      el.modalNetProfit.textContent = formatCoin(data.item.profitPerFlip);
      el.modalRoi.textContent = data.item.roiPercent !== null ? `${data.item.roiPercent}%` : "-";

      el.modalBuyVolume.textContent = formatInt(data.item.buyVolume);
      el.modalSellVolume.textContent = formatInt(data.item.sellVolume);

      el.modalBudgetRequired.textContent = formatCoin(data.item.requiredBudget);
      el.modalCandidateQty.textContent = data.item.candidateQuantity ? `Matched qty: ${data.item.candidateQuantity}` : "Depth: -";

      if (data.item.lastUpdated) {
        el.modalLastFetch.textContent = new Date(data.item.lastUpdated).toLocaleString();
      } else {
        el.modalLastFetch.textContent = "Never";
      }

      updateModalFavoriteButton(itemId);
      renderChartHistory(data.history || []);
    } catch (e) {
      console.error("Error opening item details:", e);
    }
  }

  function updateModalFavoriteButton(itemId) {
    const isFav = state.favorites.has(itemId);
    el.modalFavoriteBtn.textContent = isFav ? "★ Remove from Watchlist" : "☆ Add to Watchlist";
  }

  function closeDetailModal() {
    el.detailModalBackdrop.classList.add("is-hidden");
    state.selectedItem = null;
  }

  function renderChartHistory(history) {
    if (state.chartInstance) {
      state.chartInstance.destroy();
      state.chartInstance = null;
    }

    if (!el.itemHistoryChart || typeof Chart === "undefined") return;
    const ctx = el.itemHistoryChart.getContext("2d");

    const labels = history.map((pt) => {
      const d = new Date(pt.capturedAt * 1000);
      return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    });

    const sellPrices = history.map((pt) => pt.sellOfferPrice);
    const buyPrices = history.map((pt) => pt.buyOrderPrice);

    const isDark = state.theme === "dark";
    const gridColor = isDark ? "rgba(255, 255, 255, 0.08)" : "rgba(0, 0, 0, 0.08)";
    const textColor = isDark ? "#8b949e" : "#656d76";

    state.chartInstance = new Chart(ctx, {
      type: "line",
      data: {
        labels: labels.length ? labels : ["Now"],
        datasets: [
          {
            label: "Sell Offer (Ask)",
            data: sellPrices.length ? sellPrices : [state.selectedItem ? state.selectedItem.sellOfferPrice : 0],
            borderColor: "#f85149",
            backgroundColor: "rgba(248, 81, 73, 0.1)",
            borderWidth: 2,
            tension: 0.2,
            pointRadius: 3,
          },
          {
            label: "Buy Order (Bid)",
            data: buyPrices.length ? buyPrices : [state.selectedItem ? state.selectedItem.buyOrderPrice : 0],
            borderColor: "#58a6ff",
            backgroundColor: "rgba(88, 166, 255, 0.1)",
            borderWidth: 2,
            tension: 0.2,
            pointRadius: 3,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            mode: "index",
            intersect: false,
          },
        },
        scales: {
          x: {
            grid: { color: gridColor },
            ticks: { color: textColor, maxTicksLimit: 6 },
          },
          y: {
            grid: { color: gridColor },
            ticks: { color: textColor },
          },
        },
      },
    });
  }

  // -------------------------------------------------------------------------
  // Theme Management
  // -------------------------------------------------------------------------

  function loadTheme() {
    const saved = localStorage.getItem("craftersmc_theme");
    if (saved) {
      state.theme = saved;
    } else if (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches) {
      state.theme = "light";
    } else {
      state.theme = "dark";
    }
    applyTheme();
  }

  function applyTheme() {
    document.documentElement.setAttribute("data-theme", state.theme);
    if (el.themeIcon) {
      el.themeIcon.textContent = state.theme === "dark" ? "🌙" : "☀️";
    }
    if (state.chartInstance) {
      renderChartHistory([]);
    }
  }

  function toggleTheme() {
    state.theme = state.theme === "dark" ? "light" : "dark";
    localStorage.setItem("craftersmc_theme", state.theme);
    applyTheme();
  }

  // -------------------------------------------------------------------------
  // Event Bindings
  // -------------------------------------------------------------------------

  function bindEvents() {
    el.themeToggleBtn.addEventListener("click", toggleTheme);
    el.logoutBtn.addEventListener("click", handleLogout);
    el.loginForm.addEventListener("submit", handleLoginSubmit);

    // Search input
    let searchDebounceTimer = null;
    el.searchInput.addEventListener("input", (e) => {
      state.searchQuery = e.target.value.trim();
      if (state.searchQuery) {
        el.clearSearchBtn.classList.remove("is-hidden");
      } else {
        el.clearSearchBtn.classList.add("is-hidden");
      }
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = setTimeout(fetchMarketData, 250);
    });

    el.clearSearchBtn.addEventListener("click", () => {
      el.searchInput.value = "";
      state.searchQuery = "";
      el.clearSearchBtn.classList.add("is-hidden");
      fetchMarketData();
    });

    // Lookback Select
    el.lookbackSelect.addEventListener("change", (e) => {
      state.lookbackWindow = e.target.value;
      fetchMarketData();
    });

    // Sort column & direction
    el.sortSelect.addEventListener("change", (e) => {
      state.sortBy = e.target.value;
      fetchMarketData();
    });

    el.sortDirBtn.addEventListener("click", () => {
      state.sortDir = state.sortDir === "asc" ? "desc" : "asc";
      el.sortDirIcon.textContent = state.sortDir === "asc" ? "↑" : "↓";
      fetchMarketData();
    });

    // Thresholds
    let filterDebounceTimer = null;
    function handleThresholdChange() {
      clearTimeout(filterDebounceTimer);
      filterDebounceTimer = setTimeout(() => {
        state.minProfit = el.minProfitInput.value ? parseFloat(el.minProfitInput.value) : null;
        state.minVolume = el.minVolumeInput.value ? parseInt(el.minVolumeInput.value, 10) : null;
        state.budgetCap = el.budgetCapInput.value ? parseFloat(el.budgetCapInput.value) : null;
        fetchMarketData();
      }, 300);
    }

    el.minProfitInput.addEventListener("input", handleThresholdChange);
    el.minVolumeInput.addEventListener("input", handleThresholdChange);
    el.budgetCapInput.addEventListener("input", handleThresholdChange);

    // Favorites only toggle
    el.favoritesOnlyCheckbox.addEventListener("change", (e) => {
      state.favoritesOnly = e.target.checked;
      fetchMarketData();
    });

    // Reset filters
    function resetFilters() {
      el.searchInput.value = "";
      el.clearSearchBtn.classList.add("is-hidden");
      el.minProfitInput.value = "";
      el.minVolumeInput.value = "";
      el.budgetCapInput.value = "";
      el.favoritesOnlyCheckbox.checked = false;
      el.sortSelect.value = "profit";
      state.searchQuery = "";
      state.minProfit = null;
      state.minVolume = null;
      state.budgetCap = null;
      state.favoritesOnly = false;
      state.sortBy = "profit";
      state.sortDir = "desc";
      el.sortDirIcon.textContent = "↓";
      fetchMarketData();
    }

    el.resetFiltersBtn.addEventListener("click", resetFilters);
    el.emptyResetBtn.addEventListener("click", resetFilters);

    // Modal controls
    el.closeModalBtn.addEventListener("click", closeDetailModal);
    el.modalDoneBtn.addEventListener("click", closeDetailModal);
    el.detailModalBackdrop.addEventListener("click", (e) => {
      if (e.target === el.detailModalBackdrop) closeDetailModal();
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !el.detailModalBackdrop.classList.contains("is-hidden")) {
        closeDetailModal();
      }
    });

    // Catalog quick star handler
    if (el.addCatalogFavBtn && el.catalogInput) {
      el.addCatalogFavBtn.addEventListener("click", async () => {
        const raw = el.catalogInput.value.trim();
        if (!raw) return;
        const match = fullCatalog.find(
          (c) =>
            c.itemId.toLowerCase() === raw.toLowerCase() ||
            c.displayName.toLowerCase() === raw.toLowerCase()
        );
        if (!match) {
          if (el.queueProgressDisplay) {
            el.queueProgressDisplay.textContent = `Unknown item: ${raw}`;
          }
          return;
        }
        if (!state.favorites.has(match.itemId)) {
          await toggleFavorite(match.itemId);
        }
        el.catalogInput.value = "";
        if (el.queueProgressDisplay) {
          el.queueProgressDisplay.textContent = `★ Starred ${match.displayName || match.itemId}`;
        }
        fetchMarketData();
      });

      el.catalogInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          el.addCatalogFavBtn.click();
        }
      });
    }

    el.modalFavoriteBtn.addEventListener("click", () => {
      if (state.selectedItem) {
        toggleFavorite(state.selectedItem.itemId);
      }
    });
  }

  // Run on DOM ready
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
