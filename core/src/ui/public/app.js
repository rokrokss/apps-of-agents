const $ = (id) => document.getElementById(id);
const icons = { discord: "D", telegram: "↗", whatsapp: "W", reddit: "r/" };
const descriptions = {
  discord: "Servers, channels, and conversations. All within reach of your dot.",
  telegram: "Your conversations and contacts, connected through your own account.",
  whatsapp: "Your chats, connected with a linked device on this computer.",
  reddit: "Posts and comments in a subreddit you moderate, through a bridge app on Reddit.",
};
const apps = ["discord", "telegram", "whatsapp", "reddit"];
// Bot-token apps have no account sign-in step.
const botApps = ["discord", "reddit"];
const accountKind = (id) =>
  id === "reddit"
    ? "Bot account + Reddit bridge"
    : botApps.includes(id)
      ? "Bot account"
      : "Personal account";
const snowflake = /^\d{17,20}$/;
let token = "";
let selected = "overview";
try {
  const fragment = new URLSearchParams(location.hash.slice(1));
  token = fragment.get("token") || sessionStorage.getItem("setup-token") || "";
  if (token) sessionStorage.setItem("setup-token", token);
  selected = sessionStorage.getItem("setup-app") || "overview";
} catch {
  /* The current tab can still use a fragment token without storage. */
  token = new URLSearchParams(location.hash.slice(1)).get("token") || "";
}
if (location.hash) history.replaceState(null, "", location.pathname);
const sections = ["overview", ...apps, "claude"];
if (!sections.includes(selected)) selected = "overview";
let state;
let loading = false;
let initialized = false;
let submitting = false;
let screen = "account";
let watchedJob;
let ignoredJob;
let toastTimer;
let cardsMarkup = "";
let connectionNotice = false;
let qrKey = "";
let qrExpires = 0;
let passwordKey = "";
let claudeMarkup = "";
let claudeBusy = false;
const currentJob = () => state?.jobs?.[selected];
const questions = {
  discord: "Show me my Discord servers and their channels.",
  telegram: "Show me my recent Telegram conversations.",
  whatsapp: "Show me my recent WhatsApp chats.",
  reddit: "Show me the latest posts and comments in my subreddit.",
};
function clearSecrets() {
  for (const id of ["bot-token", "reddit-bot-token", "tunnel-key", "api-hash", "two-step-password"])
    $(id).value = "";
}
function clearLoginUi() {
  qrKey = "";
  qrExpires = 0;
  passwordKey = "";
  $("login-qr").removeAttribute("src");
  $("qr-panel").hidden = true;
  $("password-form").hidden = true;
  $("two-step-password").value = "";
  $("cancel-login").hidden = true;
}

function announce(message) {
  $("toast").textContent = message;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    $("toast").hidden = true;
  }, 3500);
}
function notice(message) {
  $("notice").textContent = message;
  $("notice").hidden = !message;
}
async function api(path, body) {
  const response = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
    signal: AbortSignal.timeout(60_000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Could not complete this request.");
  return result;
}
const appById = (id) => state?.apps.find((app) => app.id === id);
function status(app) {
  if (app.issue) return { text: "Needs attention", style: "warning" };
  if (!app.configured) return { text: "Not connected", style: "" };
  if (app.ready && app.processRunning && app.healthy)
    return { text: "Tunnel ready", style: "ready" };
  if (app.processRunning)
    return { text: app.healthy ? "Getting ready" : "Check connection", style: "warning" };
  if (!botApps.includes(app.id) && !app.sessionSaved)
    return { text: "Sign-in needed", style: "warning" };
  if (!app.tunnelId) {
    // Claude only: the connector, not a tunnel, serves this app.
    const served = claudeApp(app.id);
    if (!served) return { text: "Add to Claude", style: "" };
    if (!state.claude.running) return { text: "Connector stopped", style: "" };
    return served.state === "ready"
      ? { text: "Claude ready", style: "ready" }
      : {
          text: served.state === "failed" ? "Check connection" : "Getting ready",
          style: "warning",
        };
  }
  return { text: "Stopped", style: "" };
}
const claudeApp = (id) => state?.claude?.apps?.find((app) => app.id === id);
const appReady = (app) =>
  Boolean(
    (app.ready && app.processRunning && app.healthy) ||
    (!app.tunnelId && state?.claude?.running && claudeApp(app.id)?.state === "ready"),
  );
function renderCards() {
  const cards = state?.apps.filter((app) => app.kind === "built-in") || [
    { id: "discord", name: "Discord", tools: 99 },
    { id: "telegram", name: "Telegram", tools: 139 },
    { id: "whatsapp", name: "WhatsApp", tools: 17 },
    { id: "reddit", name: "Reddit", tools: 7, events: true },
  ];
  const markup = cards
    .map((app) => {
      const badge = status(app);
      const action = app.configured ? "Manage connection" : `Connect ${app.name}`;
      return `<article class="app-card"><div class="card-top"><div class="app-icon ${app.id}" aria-hidden="true">${icons[app.id]}</div><span class="badge ${badge.style}">${badge.text}</span></div><h3>${app.name}</h3><p>${descriptions[app.id]}</p><div class="card-meta"><span>${app.tools} tools${app.events ? " + events" : ""}</span><i></i><span>${accountKind(app.id)}</span></div><button class="card-button" data-select="${app.id}">${action}<span aria-hidden="true">↗</span></button></article>`;
    })
    .join("");
  // Preserve keyboard focus when polling returns unchanged cards.
  if (markup !== cardsMarkup) {
    $("app-cards").innerHTML = markup;
    cardsMarkup = markup;
  }
  $("next-step").disabled = !initialized;
  const ready = cards.filter(appReady).length;
  $("connection-count").textContent = initialized
    ? `${ready} of ${cards.length} ready`
    : "Checking connections…";
  for (const app of cards) $("nav-" + app.id).classList.toggle("ready", appReady(app));
  $("nav-claude").classList.toggle("ready", Boolean(state?.claude?.running));
}
function setScreen(next, focus = false) {
  screen = next;
  if (next !== "progress") clearLoginUi();
  for (const id of ["account", "tunnel", "progress", "manage"])
    $(id + "-screen").hidden = id !== next;
  const order = ["account", "tunnel", "progress", "manage"];
  document.querySelectorAll("[data-step]").forEach((element) => {
    element.classList.toggle("active", element.dataset.step === next);
    element.classList.toggle("done", order.indexOf(element.dataset.step) < order.indexOf(next));
    if (element.dataset.step === next) element.setAttribute("aria-current", "step");
    else element.removeAttribute("aria-current");
  });
  if (focus) {
    const heading =
      next === "account"
        ? $(selected + "-account").querySelector("h2")
        : $(next + "-screen").querySelector("h2");
    heading?.setAttribute("tabindex", "-1");
    heading?.focus({ preventScroll: true });
  }
}
function populateSettings() {
  const app = appById(selected);
  clearSecrets();
  $("tunnel-id").value = app?.tunnelId || "";
  $("guilds").value = app?.guilds || "all";
  $("api-id").value = app?.apiId || "";
  $("bridge-port").value = app?.bridgePort || "8766";
  $("outbox-channel").value = app?.outboxChannelId || "";
  $("inbox-channel").value = app?.inboxChannelId || "";
  $("bridge-bot").value = app?.bridgeBotId || "";
  $("hash-saved").hidden = !app?.credentialsSaved;
  for (const id of ["bot-saved", "reddit-bot-saved"]) $(id).hidden = !app?.credentialsSaved;
  // A Claude-only app has credentials but no tunnel key.
  const keySaved = Boolean(app?.credentialsSaved && app?.tunnelId);
  $("key-saved").hidden = !keySaved;
  for (const id of ["bot-help", "reddit-bot-help"])
    $(id).textContent = app?.credentialsSaved
      ? "Leave blank to keep your saved bot token, or paste a new one."
      : "Stored privately on this computer. It won’t be shown again.";
  $("key-help").textContent = keySaved
    ? "Leave blank to keep your saved runtime key, or paste a new one."
    : "Your key is saved locally and never returned to this page.";
}
function selectApp(id) {
  if (!sections.includes(id)) return;
  clearSecrets();
  clearLoginUi();
  selected = id;
  try {
    sessionStorage.setItem("setup-app", id);
  } catch {
    /* Optional. */
  }
  document
    .querySelectorAll(".nav-item")
    .forEach((element) => element.classList.toggle("active", element.dataset.select === id));
  $("overview").hidden = id !== "overview";
  $("claude").hidden = id !== "claude";
  $("detail").hidden = id === "overview" || id === "claude";
  if (id === "claude") {
    populateClaude();
    renderClaude();
  }
  if (id === "overview" || id === "claude") return;
  const app = appById(id) || {
    id,
    name: id === "whatsapp" ? "WhatsApp" : id[0].toUpperCase() + id.slice(1),
  };
  $("detail-title").textContent = app.name;
  $("detail-icon").className = `app-icon ${id}`;
  $("detail-icon").textContent = icons[id];
  $("detail-description").textContent = descriptions[id];
  for (const name of apps) $(name + "-account").hidden = name !== id;
  $("account-meta").textContent =
    `${app.tools || ""} tools${app.events ? " + events" : ""} · ${accountKind(id)}`;
  $("tunnel-app-title").textContent = `Create a tunnel for ${app.name}`;
  $("setup-summary").textContent =
    id === "discord"
      ? "We’ll verify the bot, save your settings, and start the tunnel."
      : id === "reddit"
        ? "We’ll check that the bot can read both channels, save your settings, and start the tunnel."
        : "We’ll prepare this app, show a QR code to approve on your phone, and start the tunnel after sign-in.";
  $("connect-button").firstChild.textContent = botApps.includes(id)
    ? "Save & connect "
    : "Continue to sign-in ";
  $("finish-intro").textContent = `Your tunnel is ready. Now add ${app.name} to ChatGPT.`;
  $("tunnel-label").textContent = `YOUR ${app.name.toUpperCase()} TUNNEL`;
  $("first-question").textContent = `“${questions[id]}”`;
  $("copy-question").dataset.copy = questions[id];
  $("qr-title").textContent = `Open ${app.name} on your phone`;
  $("qr-instructions").textContent =
    id === "telegram"
      ? "Go to Settings → Devices → Link Desktop Device. Scan this code and approve the login."
      : "Go to Settings (or the Android menu) → Linked devices → Link a device. Scan this code and approve linking.";
  populateSettings();
  const job = currentJob();
  if (
    job?.status === "running" ||
    (["failed", "cancelled"].includes(job?.status) && job.id !== ignoredJob)
  ) {
    watchedJob = job.id;
    setScreen("progress");
  } else setScreen(app.configured ? "manage" : "account");
  renderDetail();
}
async function renderLogin(job) {
  const app = selected;
  const running = job?.status === "running";
  $("cancel-login").hidden = !running || !["login", "qr", "password"].includes(job.stage);
  $("cancel-login").disabled = false;
  if (running && job.qr && job.qr.expiresAt > Date.now()) {
    const key = `${app}:${job.id}:${job.qr.version}`;
    if (qrKey !== key) {
      qrKey = key;
      qrExpires = job.qr.expiresAt;
      $("login-qr").removeAttribute("src");
      $("qr-panel").hidden = true;
      try {
        const result = await api(
          `/api/${app}/qr?jobId=${encodeURIComponent(job.id)}&version=${job.qr.version}`,
        );
        if (qrKey === key && qrExpires > Date.now() && selected === app && screen === "progress") {
          $("login-qr").src = result.image;
          $("qr-panel").hidden = false;
        }
      } catch {
        if (qrKey === key) {
          qrKey = "";
          $("qr-panel").hidden = true;
        }
      }
    }
  } else {
    qrKey = "";
    qrExpires = 0;
    $("qr-panel").hidden = true;
    $("login-qr").removeAttribute("src");
  }
  if (selected !== app || screen !== "progress" || currentJob() !== job) return;
  const challenge = running && job.stage === "password" ? job.passwordRequestId : "";
  if (passwordKey !== challenge) {
    passwordKey = challenge;
    $("two-step-password").value = "";
  }
  $("password-form").hidden = !challenge;
}
// Reddit's MCP Event: whether a dot subscribed, and how the last delivery went.
function renderEvents(app) {
  const shown = selected === "reddit" && app.configured;
  $("reddit-events").hidden = !shown;
  if (!shown) return;
  const status = app.eventStatus;
  const waiting = status?.pending ? ` · ${status.pending} waiting` : "";
  $("event-status").textContent = !status
    ? ""
    : status.subscriptions
      ? `Subscribed${waiting}`
      : status.endedAt
        ? "Subscription ended · subscribe again"
        : "Not subscribed";
  const last = status?.lastDelivery;
  const when = last && new Date(last.at).toLocaleString();
  $("event-delivery").textContent = !last
    ? "No events delivered yet."
    : last.status >= 200 && last.status < 300
      ? `Last delivery ${when}: accepted.`
      : `Last delivery ${when} failed (${last.error || `HTTP ${last.status}`}).` +
        (status.queued ? ` ${status.queued} waiting to retry.` : "");
}
function renderDetail() {
  if (selected === "overview" || selected === "claude") return;
  const app = appById(selected);
  if (!app) return;
  const badge = status(app);
  $("detail-status").textContent = badge.text;
  $("detail-status").className = `badge ${badge.style}`;
  $("app-issue").textContent = app.issue || "";
  $("app-issue").hidden = !app.issue;
  const job = currentJob();
  const busy = job?.status === "running" || submitting;
  const ready = app.ready && app.processRunning && app.healthy;
  const claudeOnly = app.configured && !app.tunnelId;
  $("runtime-dot").classList.toggle("ready", appReady(app));
  $("runtime-title").textContent = claudeOnly
    ? "Used from Claude"
    : ready
      ? "Your private tunnel is ready"
      : app.processRunning
        ? "Waiting for the tunnel"
        : "Your tunnel is stopped";
  $("runtime-description").textContent = claudeOnly
    ? claudeApp(selected)
      ? "This app has no OpenAI tunnel. The Claude connector serves it."
      : "This app has no OpenAI tunnel. Add it in the Claude section to use it from Claude."
    : ready
      ? "MCP is available through this tunnel. You can close this page."
      : app.processRunning
        ? "Status updates automatically. If this takes too long, stop the tunnel and check your settings."
        : "Start it to connect from your AI app. Your settings are saved.";
  $("open-claude").hidden = !claudeOnly;
  $("start-button").hidden =
    claudeOnly || Boolean(app.processRunning) || (!botApps.includes(selected) && !app.sessionSaved);
  $("login-button").hidden = botApps.includes(selected) || Boolean(app.processRunning);
  $("login-button").textContent = app.sessionSaved ? "Sign in again" : "Sign in with QR";
  $("stop-button").hidden = !app.processRunning;
  $("edit-settings").disabled = Boolean(app.processRunning || busy);
  $("edit-settings").title = app.processRunning
    ? "Stop the tunnel before editing settings."
    : "Edit your saved settings";
  $("finish-guide").hidden = !ready;
  // The bridge ignores requests until its install settings name this computer's bot.
  $("reddit-handoff").hidden = !(selected === "reddit" && app.configured);
  $("agent-bot-id").textContent = app.agentBotId || "";
  $("copy-agent-id").dataset.copy = app.agentBotId || "";
  $("agent-id-row").hidden = !app.agentBotId;
  $("agent-id-missing").hidden = Boolean(app.agentBotId);
  renderEvents(app);
  $("saved-tunnel").textContent = app.tunnelId || "";
  document.querySelectorAll("[data-action]").forEach((button) => {
    button.disabled = Boolean(busy);
  });

  if (job && job.id !== ignoredJob && job.status === "running") {
    watchedJob = job.id;
    setScreen("progress");
  }
  if (screen === "progress" && job && job.id === watchedJob) {
    if (job.status === "succeeded") {
      setScreen("manage", true);
      announce(job.message);
    } else {
      $("progress-title").textContent =
        job.status === "cancelled"
          ? "Login cancelled."
          : job.status === "failed"
            ? "Let’s try that again."
            : job.action === "stop"
              ? "Stopping your tunnel."
              : "Connecting the dots.";
      $("progress-message").textContent = job.message;
      $("progress-symbol").textContent = job.status === "failed" ? "!" : "↻";
      $("progress-symbol").classList.toggle("spinning", job.status === "running");
      $("recovery-actions").hidden = job.status === "running";
      $("retry-login").hidden =
        botApps.includes(selected) || !app.configured || Boolean(app.processRunning);
      $("back-to-settings").hidden = Boolean(app.processRunning);
      $("retry-start").hidden =
        !app.configured ||
        !app.tunnelId ||
        job.action === "stop" ||
        (!botApps.includes(selected) && !app.sessionSaved);
      $("retry-stop").hidden = !app.processRunning;
      $("copy-doctor").dataset.copy = app.commands.at(-1);
      void renderLogin(job);
    }
  }
}
// The Claude section: connector settings, its state, approvals and connections.
function populateClaude() {
  const claude = state?.claude;
  if (!claude) return;
  $("public-url").value = claude.publicUrl || "";
  $("connector-port").value = claude.port ? String(claude.port) : "";
  const chosen = new Set((claude.apps || []).map((app) => app.id));
  const choices = $("claude-app-choices");
  choices.replaceChildren();
  for (const app of state.apps.filter((item) => item.kind === "built-in")) {
    const label = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.value = app.id;
    box.checked = chosen.has(app.id);
    // Only an app that is set up can be served.
    box.disabled = !app.configured && !box.checked;
    label.classList.toggle("unavailable", box.disabled);
    label.append(box, app.configured ? app.name : `${app.name} (not set up)`);
    choices.append(label);
  }
}
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function button(text, className, data) {
  const node = element("button", text, className);
  node.type = "button";
  Object.assign(node.dataset, data);
  return node;
}
function renderClaude() {
  const claude = state?.claude;
  if (!claude) return;
  const port = claude.port || 3220;
  $("funnel-command").textContent = `tailscale funnel --bg ${port}`;
  $("copy-funnel").dataset.copy = `tailscale funnel --bg ${port}`;
  $("forward-target").textContent = `127.0.0.1:${port}`;
  $("claude-issue").textContent = claude.issue || "";
  $("claude-issue").hidden = !claude.issue;
  const failed = (claude.apps || []).filter((app) => app.state === "failed");
  $("claude-status").textContent = !claude.configured
    ? "Not set up"
    : !claude.running
      ? "Stopped"
      : failed.length
        ? "Needs attention"
        : "Running";
  $("claude-status").className =
    `badge ${claude.running ? (failed.length ? "warning" : "ready") : ""}`;
  $("claude-dot").classList.toggle("ready", Boolean(claude.running));
  $("claude-title").textContent = !claude.configured
    ? "Set up the connector below"
    : claude.running
      ? "The connector is running"
      : "The connector is stopped";
  $("claude-description").textContent = !claude.configured
    ? "Choose the public address and the apps Claude may use, then start it."
    : claude.running
      ? `${claude.publicUrl} → 127.0.0.1:${claude.port}. Keep this computer on for Claude to reach your apps.`
      : "Claude can’t reach your apps until you start it. Your settings are saved.";
  $("claude-start").hidden = !claude.configured || claude.running;
  $("claude-stop").hidden = !claude.running;
  $("claude-save").disabled = claudeBusy || claude.running;
  $("claude-form-help").textContent = claude.running
    ? "Stop the connector before changing its settings."
    : "Saving doesn’t start anything. Start the connector above when you’re ready.";
  document.querySelectorAll("[data-claude]").forEach((node) => (node.disabled = claudeBusy));
  // Rebuild lists only when they change, so polling keeps keyboard focus.
  const lists = JSON.stringify([
    claude.configured && claude.apps,
    claude.running,
    claude.pending,
    claude.connectionList,
  ]);
  if (lists === claudeMarkup) return;
  claudeMarkup = lists;
  $("claude-guide").hidden = !claude.configured;
  $("claude-urls").replaceChildren(
    ...(claude.apps || []).map((app) => {
      const row = element("div", undefined, "copy-row tunnel-copy");
      const text = element("div");
      text.append(
        element("span", `${app.id.toUpperCase()} SERVER URL`, "eyebrow"),
        element("code", app.url),
      );
      const detail = app.error ? element("p", app.error, "field-help") : undefined;
      if (detail) text.append(detail);
      row.append(text, button("Copy URL", "secondary", { copy: app.url }));
      return row;
    }),
  );
  $("claude-pending").hidden = !claude.pending?.length;
  $("claude-approvals").replaceChildren(
    ...(claude.pending || []).map((item) => {
      const row = element("div", undefined, "claude-row");
      const text = element("div");
      text.append(
        element("code", item.code, "approval-code"),
        element(
          "span",
          `${item.client} wants to use ${item.appName}. Sends you back to ${item.redirectOrigin}.`,
        ),
      );
      const actions = element("div", undefined, "claude-actions");
      actions.append(
        button("Deny", "secondary", { claude: "deny", id: item.id }),
        button("Approve", "primary", { claude: "approve", id: item.id }),
      );
      row.append(text, actions);
      return row;
    }),
  );
  $("claude-connections-panel").hidden = !claude.running;
  const connections = claude.connectionList || [];
  $("claude-connections").replaceChildren(
    ...(connections.length
      ? connections.map((item) => {
          const row = element("div", undefined, "claude-row");
          const text = element("div");
          const last = item.lastToolAt
            ? `last used ${new Date(item.lastToolAt).toLocaleString()}`
            : "no tools used yet";
          text.append(
            element("strong", `${item.client} · ${appById(item.app)?.name || item.app}`),
            element(
              "span",
              `Connected ${new Date(item.created).toLocaleDateString()} · ${last}` +
                (item.current ? "" : " · the address changed, so it must connect again"),
            ),
          );
          row.append(
            text,
            button("Disconnect", "secondary", { claude: "disconnect", id: item.id }),
          );
          return row;
        })
      : [element("p", "No connections yet. Add an app URL in Claude to connect.", "field-help")]),
  );
  document.querySelectorAll("[data-claude]").forEach((node) => (node.disabled = claudeBusy));
}
async function claudeAction(action, body = {}) {
  if (claudeBusy) return;
  notice("");
  claudeBusy = true;
  renderClaude();
  try {
    const result = await api(`/api/claude/${action}`, body);
    if (action === "tailscale") {
      $("public-url").value = result.publicUrl;
      return;
    }
    announce(
      {
        setup: "Saved. Start the connector when the public address forwards to it.",
        start: "The connector is running.",
        stop: "The connector stopped.",
        approve: "Approved. Claude continues on its own.",
        deny: "Denied.",
        disconnect: "Disconnected.",
      }[action],
    );
  } catch (error) {
    notice(error.message || "Could not complete this request.");
  } finally {
    claudeBusy = false;
    await refresh();
    if (action === "setup") populateClaude();
    renderClaude();
  }
}
$("claude-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const url = $("public-url");
  url.setCustomValidity(
    /^https:\/\/[^/\s]+\/?$/.test(url.value.trim())
      ? ""
      : "Enter an https:// address, without a path.",
  );
  if (!url.reportValidity()) return;
  const port = $("connector-port");
  const value = port.value.trim();
  port.setCustomValidity(
    !value || (/^\d+$/.test(value) && Number(value) >= 1024 && Number(value) <= 65535)
      ? ""
      : "Use a port between 1024 and 65535.",
  );
  if (!port.reportValidity()) return;
  const chosen = [...$("claude-app-choices").querySelectorAll("input:checked")].map(
    (box) => box.value,
  );
  if (!chosen.length) {
    notice("Choose at least one app for Claude.");
    return;
  }
  void claudeAction("setup", {
    publicUrl: url.value.trim(),
    apps: chosen,
    ...(value ? { port: value } : {}),
  });
});
$("use-tailscale").addEventListener("click", () => void claudeAction("tailscale"));
for (const id of ["public-url", "connector-port"])
  $(id).addEventListener("input", () => $(id).setCustomValidity(""));
async function refresh() {
  if (loading) return;
  if (!token) {
    notice(
      "Open the setup link printed by apps-of-agents ui in your terminal to unlock this page.",
    );
    return;
  }
  loading = true;
  $("refresh").disabled = true;
  try {
    state = await api("/api/state");
    const first = !initialized;
    initialized = true;
    if (connectionNotice) notice("");
    connectionNotice = false;
    renderCards();
    $("prerequisite").hidden = state.tunnelClientInstalled;
    if (first) selectApp(selected);
    else {
      renderDetail();
      renderClaude();
    }
  } catch (error) {
    connectionNotice = true;
    notice(
      error.name === "TypeError" || error.name === "TimeoutError"
        ? "The setup center isn’t responding. Check the terminal running apps-of-agents ui, then refresh this page."
        : error.message,
    );
  } finally {
    loading = false;
    $("refresh").disabled = false;
  }
}
async function mutate(action, input = {}) {
  if (!state || submitting || currentJob()?.status === "running") return;
  const app = selected;
  notice("");
  submitting = true;
  $("connect-button").disabled = true;
  renderDetail();
  try {
    const job = await api(`/api/${app}/${action}`, input);
    state.jobs[app] = job;
    if (selected !== app) return;
    watchedJob = job.id;
    ignoredJob = undefined;
    setScreen("progress", true);
    renderDetail();
  } catch (error) {
    if (selected === app) {
      notice(error.message || "Could not connect. Please try again.");
      if (action === "setup") setScreen("account", true);
    }
  } finally {
    submitting = false;
    $("connect-button").disabled = false;
    renderDetail();
  }
}
function validAccount() {
  if (selected === "whatsapp") return true;
  if (selected === "reddit") {
    const token = $("reddit-bot-token");
    token.setCustomValidity(
      !token.value.trim() && !appById(selected)?.credentialsSaved
        ? "Enter the agent bot’s token."
        : "",
    );
    if (!token.reportValidity()) return false;
    for (const [id, label] of [
      ["outbox-channel", "outbox channel"],
      ["inbox-channel", "inbox channel"],
      ["bridge-bot", "bridge bot"],
    ]) {
      const field = $(id);
      field.setCustomValidity(
        snowflake.test(field.value.trim()) ? "" : `Paste the ${label} ID (17–20 digits).`,
      );
      if (!field.reportValidity()) return false;
    }
    return true;
  }
  if (selected === "telegram") {
    const id = $("api-id");
    id.setCustomValidity(
      /^[1-9][0-9]*$/.test(id.value.trim()) ? "" : "Enter your Telegram API ID.",
    );
    if (!id.reportValidity()) return false;
    const hash = $("api-hash");
    hash.setCustomValidity(
      /^[a-fA-F0-9]{32}$/.test(hash.value.trim()) ||
        (!hash.value && appById(selected)?.credentialsSaved)
        ? ""
        : "Enter the 32-character API hash.",
    );
    return hash.reportValidity();
  }
  const field = $("bot-token");
  field.setCustomValidity(
    !field.value.trim() && !appById(selected)?.credentialsSaved
      ? "Enter your Discord bot token."
      : "",
  );
  return field.reportValidity();
}
$("next-step").addEventListener("click", () => {
  if (validAccount()) setScreen("tunnel", true);
});
$("previous-step").addEventListener("click", () => setScreen("account", true));
$("bot-token").addEventListener("input", () => $("bot-token").setCustomValidity(""));
$("tunnel-id").addEventListener("input", () => $("tunnel-id").setCustomValidity(""));
$("tunnel-key").addEventListener("input", () => $("tunnel-key").setCustomValidity(""));
$("setup-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (screen === "account") {
    if (validAccount()) setScreen("tunnel", true);
    return;
  }
  // Both fields blank: the app is used from Claude only (or keeps its saved tunnel).
  const tunnel = $("tunnel-id");
  tunnel.setCustomValidity(
    !tunnel.value.trim() || /^tunnel_[a-zA-Z0-9_-]+$/.test(tunnel.value.trim())
      ? ""
      : "Enter your tunnel ID, starting with tunnel_, or leave it blank.",
  );
  if (!tunnel.reportValidity()) return;
  const key = $("tunnel-key");
  const saved = appById(selected);
  key.setCustomValidity(
    tunnel.value.trim() && !key.value.trim() && !(saved?.credentialsSaved && saved?.tunnelId)
      ? "Enter your tunnel runtime API key."
      : "",
  );
  if (!key.reportValidity()) return;
  const input = {
    tunnelId: tunnel.value.trim(),
    tunnelKey: key.value.trim(),
    ...(selected === "discord"
      ? { botToken: $("bot-token").value.trim(), guilds: $("guilds").value.trim() || "all" }
      : selected === "reddit"
        ? {
            botToken: $("reddit-bot-token").value.trim(),
            outboxChannel: $("outbox-channel").value.trim(),
            inboxChannel: $("inbox-channel").value.trim(),
            bridgeBot: $("bridge-bot").value.trim(),
          }
        : selected === "telegram"
          ? { apiId: $("api-id").value.trim(), apiHash: $("api-hash").value.trim() }
          : { bridgePort: $("bridge-port").value.trim() || "8766" }),
  };
  clearSecrets();
  void mutate("setup", input);
});
$("edit-settings").addEventListener("click", () => {
  ignoredJob = currentJob()?.id;
  populateSettings();
  setScreen("account", true);
});
$("back-to-settings").addEventListener("click", () => {
  ignoredJob = currentJob()?.id;
  populateSettings();
  setScreen("account", true);
});
$("copy-tunnel").addEventListener("click", () => copy(appById(selected)?.tunnelId || ""));
$("refresh").addEventListener("click", () => void refresh());
async function copy(value) {
  try {
    await navigator.clipboard.writeText(value);
    announce("Copied to clipboard.");
  } catch {
    announce("Select the text and copy it with your keyboard.");
  }
}
document.addEventListener("click", (event) => {
  const target = event.target.closest("button");
  if (!target || target.disabled) return;
  if (target.dataset.select) selectApp(target.dataset.select);
  if (target.dataset.copy) void copy(target.dataset.copy);
  if (target.dataset.action) void mutate(target.dataset.action);
  if (target.dataset.claude)
    void claudeAction(target.dataset.claude, target.dataset.id ? { id: target.dataset.id } : {});
});
renderCards();
void refresh();
setInterval(() => {
  if (!document.hidden) void refresh();
}, 2500);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void refresh();
});
// A newly printed link can open in this same tab after the UI server restarts.
// Fragment-only navigation does not reload the document, so refresh authorization.
window.addEventListener("hashchange", () => {
  const nextToken = new URLSearchParams(location.hash.slice(1)).get("token");
  if (!nextToken) return;
  token = nextToken;
  try {
    sessionStorage.setItem("setup-token", token);
  } catch {
    /* Storage is optional for the current page. */
  }
  history.replaceState(null, "", location.pathname);
  connectionNotice = true;
  void refresh();
});

for (const id of [
  "api-id",
  "api-hash",
  "reddit-bot-token",
  "outbox-channel",
  "inbox-channel",
  "bridge-bot",
])
  $(id).addEventListener("input", () => $(id).setCustomValidity(""));
$("password-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const job = currentJob();
  const password = $("two-step-password").value;
  if (!password || !job?.passwordRequestId) return;
  $("two-step-password").value = "";
  $("submit-password").disabled = true;
  try {
    await api(`/api/${selected}/password`, {
      jobId: job.id,
      requestId: job.passwordRequestId,
      password,
    });
    await refresh();
  } catch (error) {
    notice(error.message);
  } finally {
    $("submit-password").disabled = false;
  }
});
$("cancel-login").addEventListener("click", async () => {
  const job = currentJob();
  if (!job) return;
  $("cancel-login").disabled = true;
  clearLoginUi();
  try {
    await api(`/api/${selected}/cancel`, { jobId: job.id });
    await refresh();
  } catch (error) {
    notice(error.message);
  }
});
setInterval(() => {
  if (!qrExpires) return;
  const seconds = Math.max(0, Math.ceil((qrExpires - Date.now()) / 1000));
  $("qr-expiry").textContent = seconds
    ? `Refreshes in about ${seconds}s`
    : "Waiting for a fresh QR code…";
  if (!seconds) {
    qrKey = "";
    qrExpires = 0;
    $("login-qr").removeAttribute("src");
    $("qr-panel").hidden = true;
  }
}, 1000);
