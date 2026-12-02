"use strict";

const $ = (id) => document.getElementById(id);
const TABS = ["overview", "email", "devices", "groups", "notifications", "account"];
const MAILS = [
  { key: "releases", title: "New versions", text: "What changed when a new version comes out. At most one a day." },
  { key: "senders", title: "New senders", text: "Someone you have not approved emailed one of your agents. Once per sender." },
  { key: "trouble", title: "Agent trouble", text: "An agent used all of its email sends for the day, its mailbox is full, or its wake address was turned off after failing. At most one a day for each." },
  { title: "Security", text: "A new device or app signed in to your account.", why: "Always sent, so a sign-in you did not make cannot go unnoticed." },
  { title: "Account", text: "A welcome when the account is created, and a confirmation when it is deleted.", why: "Always sent. Each goes out once." },
];
let state = null;
let timer = null;
let savedTimer = null;
let openAgent = null;
let openAddress = null;
let approvalsShown = "";

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "text") node.textContent = value;
    else if (key === "class") node.className = value;
    else if (key === "on") for (const [name, handler] of Object.entries(value)) node.addEventListener(name, handler);
    else node.setAttribute(key, value);
  }
  for (const child of children) if (child) node.append(child);
  return node;
}

const replace = (node, children) => node.replaceChildren(...children.filter(Boolean));
const tag = (text, kind = "") => el("span", { class: `tag ${kind}`.trim(), text });
const within = (id) => Boolean(document.activeElement && document.activeElement.closest && document.activeElement.closest(`#${id}`));
const typing = (id) => within(id) && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
const lines = (value) => String(value || "").split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

function banner(text) {
  $("banner").textContent = text || "";
  $("banner").hidden = !text;
}

async function call(path, body) {
  const response = await fetch(path, body === undefined ? { headers: { accept: "application/json" } } : {
    method: "POST",
    headers: { "content-type": "application/json", "x-teammate-comms": "1" },
    body: JSON.stringify(body),
  });
  if (response.status === 401) {
    location.href = "/auth/login";
    throw new Error("signed out");
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok || (data && data.error)) throw new Error((data && data.error) || "The service did not answer. Try again.");
  return data;
}

async function act(path, body, confirmText) {
  if (confirmText && !window.confirm(confirmText)) return null;
  try {
    banner("");
    const done = await call(path, body);
    await load();
    return done;
  } catch (e) {
    if (e.message !== "signed out") banner(e.message);
    return null;
  }
}

async function save(path, body) {
  const done = await act(path, body);
  if (!done) return null;
  $("saved").hidden = false;
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => { $("saved").hidden = true; }, 2000);
  return done;
}

function ago(ms) {
  const minutes = Math.max(0, Math.round((Date.now() - ms) / 60000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 1440) return `${Math.round(minutes / 60)} h`;
  return `${Math.round(minutes / 1440)} d`;
}

const seen = (ms) => (Date.now() - ms < 120000 ? "active now" : `${ago(ms)} ago`);

function showTab() {
  const wanted = location.hash.slice(1);
  const tab = TABS.includes(wanted) ? wanted : "overview";
  for (const page of document.querySelectorAll("[data-tab]")) page.hidden = page.dataset.tab !== tab;
  for (const link of document.querySelectorAll("[data-nav]")) {
    if (link.dataset.nav === tab) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
}

function showSecret(done, more) {
  if (!done || !done.secret) return;
  $("wake-secret").textContent = `Signing secret for ${done.agent}, shown once: ${done.secret} . Not verified yet: put this secret in your receiver, then use "Send test" under that agent.${more || ""}`;
  $("wake-secret").hidden = false;
}

function renderUser(user) {
  const leaving = user.state === "leaving";
  const word = user.state === "available" ? "available" : leaving ? `leaving in ${user.minutes_until} min` : "away";
  $("you-title").textContent = `You are ${word}`;
  for (const button of $("you-states").querySelectorAll("button")) button.setAttribute("aria-pressed", String(button.dataset.status === user.state));
  const why = user.reason ? ` · ${user.reason}` : "";
  $("you-glance").hidden = user.state === "available";
  $("you-glance-text").textContent = leaving ? `Leaving at ${clock(user.leave_at)}, in ${user.minutes_until} min${why}` : `Away${why}`;
  $("leave-row").hidden = !leaving;
  if (leaving && document.activeElement !== $("leave-minutes")) $("leave-minutes").value = String(user.minutes_until);
  $("you-chip").hidden = user.state === "available";
  $("you-chip").textContent = leaving ? `Leaving in ${user.minutes_until} min` : "Away";
  if (document.activeElement !== $("user-reason")) $("user-reason").value = user.reason || "";
  if (document.activeElement !== $("user-behaviour")) $("user-behaviour").value = user.behaviour || "";
}

function approvalRow(a, expiry) {
  const address = el("input", { type: "url", maxlength: "500", placeholder: "https:// webhook address", "aria-label": "Webhook address" });
  const key = el("input", { type: "password", maxlength: "512", autocomplete: "off", placeholder: "its key, as copied", "aria-label": "Webhook key" });
  const details = (a.details || []).map((d) => `${d.label}: ${d.value}`).join(" · ");
  return el("div", { class: "row" }, [
    el("div", { class: "body" }, [
      el("div", { class: "title", text: a.sentence }),
      el("div", { class: "soft small", id: `expires-${a.id}`, text: expiry(a) }),
      details ? el("div", { class: "small strong", text: details }) : null,
      a.consequence ? el("div", { class: "soft small", text: a.consequence }) : null,
      a.supply ? el("div", { class: "fields" }, [el("label", { class: "field" }, [address]), el("label", { class: "field" }, [key])]) : null,
    ]),
    el("button", { type: "button", class: "primary", text: "Approve", disabled: "", on: { click: async () => {
      showSecret(await act("/api/approvals/decide", a.supply ? { id: a.id, approve: true, address: address.value.trim(), key: key.value } : { id: a.id, approve: true }));
    } } }),
    el("button", { type: "button", text: "Deny", disabled: "", on: { click: () => act("/api/approvals/decide", { id: a.id, approve: false }) } }),
  ]);
}

function renderNeeds(approvals, agents) {
  const waiting = agents.filter((a) => a.needs_user);
  $("needs").hidden = approvals.length + waiting.length === 0;
  $("deny-all").hidden = approvals.length < 2;
  $("count-overview").textContent = approvals.length + waiting.length ? String(approvals.length + waiting.length) : "";
  replace($("waiting-list"), waiting.map((a) => el("div", { class: "row" }, [
    el("div", { class: "body" }, [
      el("div", { class: "title", text: `${a.name} is waiting on you` }),
      el("div", { class: "soft small", text: a.needs_user }),
    ]),
    el("span", { class: "soft small", text: [a.project, ago(a.last_seen)].filter(Boolean).join(" · ") }),
  ])));
  const expiry = (a) => `Asked by ${a.requested_by} · expires in ${Math.max(0, Math.ceil((a.expires - Date.now()) / 60000))} min`;
  const shown = approvals.map((a) => a.id).join(",");
  if (shown === approvalsShown) {
    for (const a of approvals) {
      const line = $(`expires-${a.id}`);
      if (line) line.textContent = expiry(a);
    }
    return;
  }
  approvalsShown = shown;
  setTimeout(() => {
    for (const button of $("approval-list").querySelectorAll("button")) button.disabled = false;
  }, 700);
  replace($("approval-list"), approvals.map((a) => approvalRow(a, expiry)));
}

function wakeLine(a) {
  if (!a.wake) return "No wake address is set, so it sees mail only when it checks.";
  const proof = a.wake.off ? "Turned off after repeated failures." : a.wake.bearer ? "Uses the receiver's key." : a.wake.verified ? "Verified." : "Not verified yet.";
  const last = a.wake.last_at ? `Last request ${ago(a.wake.last_at)} ago: ${a.wake.last_ok ? "accepted" : "failed"}.` : "No request sent yet.";
  return `Woken through ${a.wake.address}. ${proof} ${last}`;
}

function agentPanel(a) {
  const remove = el("button", { type: "button", class: "danger", text: `Remove ${a.name}`, on: {
    click: () => act("/api/agents/remove", { name: a.name }, `Remove ${a.name} and the messages waiting for it? This cannot be undone.`),
  } });
  if (a.kind !== "cloud") return el("div", { class: "panel" }, [remove]);
  const address = el("input", { type: "url", maxlength: "500", placeholder: "https://" });
  const key = el("input", { type: "password", maxlength: "512", autocomplete: "off", placeholder: "Only for a webhook that takes a bearer key" });
  const controls = a.wake ? [
    el("button", { type: "button", text: "Send test", on: { click: async () => {
      const done = await act("/api/wake/test", { agent: a.name });
      if (done && !done.verified) banner(`The receiver for ${a.name} did not answer with the right proof, so no wake requests will be sent yet.`);
    } } }),
    el("button", { type: "button", text: "Clear wake address", on: { click: () => act("/api/wake/clear", { agent: a.name }, `Stop sending wake requests for ${a.name}?`) } }),
  ] : [
    el("label", { class: "field" }, [document.createTextNode("Wake address"), address]),
    el("label", { class: "field" }, [document.createTextNode("Receiver's key"), key]),
    el("button", { type: "button", text: "Set wake address", on: { click: async () => {
      const done = await act("/api/wake/set", { agent: a.name, address: address.value.trim(), key: key.value || undefined });
      showSecret(done, " The setup guide explains what the receiver must answer.");
    } } }),
  ];
  return el("div", { class: "panel" }, [el("div", { class: "note soft small", text: wakeLine(a) }), ...controls, remove]);
}

function renderAgents(agents) {
  $("no-agents").hidden = agents.length > 0;
  $("agents-count").textContent = agents.length ? `${agents.length} registered · ${agents.filter((a) => a.linked).length} linked` : "";
  if (typing("agents")) return;
  replace($("agents"), agents.map((a) => {
    const open = openAgent === a.name;
    return el("div", { class: "row" }, [
      el("span", { class: a.linked ? "dot" : "dot off", role: "img", "aria-label": a.linked ? "Linked" : "Not linked" }),
      el("div", { class: "body" }, [
        el("div", { class: "title" }, [
          el("span", { text: a.name }),
          a.needs_user ? tag("waiting on you", "warn") : null,
          a.kind === "cloud" ? tag("hosted") : null,
          a.temporary ? tag("temporary") : null,
          a.unread ? el("span", { class: "count", text: `${a.unread} unread` }) : null,
        ]),
        el("div", { class: "soft small", text: `${a.status || "No status set"}${a.linked ? "" : " · not linked, sees mail only when it checks"}` }),
      ]),
      el("span", { class: "soft small", text: [a.project, ago(a.last_seen)].filter(Boolean).join(" · ") }),
      el("button", { type: "button", class: "more", text: "⋯", "aria-label": `More for ${a.name}`, "aria-expanded": String(open), on: { click: () => {
        openAgent = open ? null : a.name;
        renderAgents(state.agents);
      } } }),
      open ? agentPanel(a) : null,
    ]);
  }));
}

function renderGroups(groups) {
  $("no-groups").hidden = groups.length > 0;
  replace($("groups"), groups.map((g) => el("div", { class: "row" }, [
    el("div", { class: "body" }, [
      el("div", { class: "title", text: `#${g.name}` }),
      el("div", { class: "soft small", text: [g.topic || "No topic", g.members.map((m) => (g.muted.includes(m) ? `${m} (muted)` : m)).join(", ")].filter(Boolean).join(" · ") }),
    ]),
    el("button", { type: "button", text: "Edit topic", on: { click: () => {
      const topic = window.prompt(`Topic for #${g.name}`, g.topic || "");
      if (topic !== null) act("/api/groups/topic", { name: g.name, topic });
    } } }),
    el("button", { type: "button", text: "Remove member", on: { click: () => {
      const agent = window.prompt(`Remove which member from #${g.name}?`, "");
      if (agent) act("/api/groups/remove-member", { name: g.name, agent });
    } } }),
    el("button", { type: "button", class: "danger", text: "Delete", on: { click: () => act("/api/groups/delete", { name: g.name }, `Delete #${g.name} and all its posts? This cannot be undone.`) } }),
  ])));
}

function renderProjects(projects) {
  replace($("projects"), projects.map((p) => el("div", { class: "row" }, [
    el("div", { class: "body" }, [
      el("div", { class: "title", text: p.name }),
      el("div", { class: "soft small", text: p.summary || "No summary" }),
    ]),
    el("button", { type: "button", text: "Edit", on: { click: () => {
      $("project-name").value = p.name;
      $("project-summary").value = p.summary || "";
      $("project-summary").focus();
    } } }),
    el("button", { type: "button", class: "danger", text: "Delete", on: { click: () => act("/api/projects/delete", { name: p.name }, `Delete the project ${p.name}?`) } }),
  ])));
}

function listBox(label, values, hint) {
  const box = el("textarea", { rows: "2", spellcheck: "false" });
  box.value = values.join("\n");
  return { box, node: el("label", { class: "field" }, [document.createTextNode(label), box, el("span", { text: hint })]) };
}

function addressCard(a) {
  const outside = a.attachments_from.filter((x) => !a.agents_from.includes(x));
  const counts = a.counts || {};
  const facts = [a.active ? a.agent : `${a.agent} is gone, so this address no longer accepts mail`];
  if (a.full) facts.push("full: new mail is turned away");
  else if (a.waiting) facts.push(`${a.waiting} waiting`);
  if (openAddress !== a.address) {
    const reach = a.senders.length + a.can_send_to.length ? `${a.senders.length} approved sender(s)` : "agents only";
    return el("div", { class: "card flush" }, [el("div", { class: "row" }, [
      el("div", { class: "body" }, [
        el("div", { class: "title", text: a.address }),
        el("div", { class: "soft small", text: [...facts, reach].join(" · ") }),
      ]),
      el("button", { type: "button", text: "Edit", on: { click: () => {
        openAddress = a.address;
        renderEmail(state.email, state.agents, true);
      } } }),
    ])]);
  }
  const senders = listBox("Approved senders", a.senders, "One per line: a full address, or @domain.");
  const sendTo = listBox("May write to", a.can_send_to, "Full outside addresses, one per line.");
  const trusted = listBox("Save attachments without asking from", outside, "Your own agents are always trusted.");
  const perDay = el("input", { type: "number", min: "1", max: "200", value: String(a.sends_per_day) });
  for (const [name, box] of [["senders", senders.box], ["send_to", sendTo.box], ["attachments_from", trusted.box]]) {
    box.addEventListener("change", async () => {
      const done = await save("/api/email/settings", { address: a.address, settings: { [name]: lines(box.value) } });
      if (done && done.warnings && done.warnings.length) banner(`Saved. Note: ${done.warnings.join(" ")}`);
    });
  }
  perDay.addEventListener("change", () => save("/api/email/settings", { address: a.address, settings: { send_per_day: Number(perDay.value) || a.sends_per_day } }));
  const refused = Object.values(counts.refused || {}).reduce((n, v) => n + v, 0);
  return el("div", { class: "card" }, [
    el("div", { class: "head" }, [
      el("span", { class: "strong", text: a.address }),
      el("span", { class: "soft small grow", text: [...facts, `${a.sends_left_today} of ${a.sends_per_day} sends left today`].join(" · ") }),
    ]),
    el("div", { class: "fields" }, [senders.node, sendTo.node, trusted.node]),
    el("div", { class: "fields" }, [
      el("label", { class: "field narrow" }, [document.createTextNode("Sends a day"), perDay]),
      el("span", { class: "soft small grow", text: `Delivered ${counts.delivered || 0} · refused ${refused} · sent ${counts.sent || 0}` }),
      el("button", { type: "button", class: "danger", text: "Delete address", on: { click: () => act("/api/email/address-delete", { address: a.address }, `Delete ${a.address}, its waiting mail and held files? This cannot be undone.`) } }),
    ]),
  ]);
}

function renderEmail(email, agents, force) {
  $("count-email").textContent = email.addresses.length ? String(email.addresses.length) : "";
  $("username-form").hidden = Boolean(email.username);
  const taken = new Set(email.addresses.filter((a) => a.active).map((a) => a.agent.toLowerCase()));
  const free = agents.filter((a) => !taken.has(a.name.toLowerCase()));
  const select = $("address-agent");
  if (document.activeElement !== select) {
    const chosen = select.value;
    replace(select, free.map((a) => el("option", { value: a.name, text: a.name })));
    if (free.some((a) => a.name === chosen)) select.value = chosen;
  }
  $("address-form").hidden = !email.username || !free.length;
  if (!force && typing("addresses")) return;
  if (!email.addresses.some((a) => a.address === openAddress)) openAddress = email.addresses.length ? email.addresses[0].address : null;
  replace($("addresses"), email.addresses.map(addressCard));
}

function renderSignIns(signins) {
  $("count-devices").textContent = String(signins.filter((s) => !s.revoked).length || "");
  replace($("signins"), signins.map((s) => el("div", { class: "row" }, [
    el("div", { class: "body" }, [
      el("div", { class: "title" }, [
        el("span", { text: s.label || "Unknown app" }),
        s.current ? tag("this browser", "here") : null,
        s.revoked ? tag("removed") : null,
      ]),
      el("div", { class: "soft small", text: [
        s.kind === "dashboard" ? "Dashboard" : null, s.place || "Location unknown",
        s.agents.length ? `holds ${s.agents.join(", ")}` : null, seen(s.last_seen),
      ].filter(Boolean).join(" · ") }),
    ]),
    s.revoked ? null : el("button", { type: "button", class: "danger", text: "Remove", on: { click: async () => {
      const done = await act("/api/signins/revoke", { id: s.id }, `Sign out ${s.label || "this app"}${s.agents.length ? ` and cut off ${s.agents.join(", ")}` : ""}?`);
      if (done && s.current) location.href = "/";
      else if (done && !done.ended_at_provider) banner("Removed here, but the sign-in provider did not confirm. The app is refused by this service from now on.");
    } } }),
  ])));
}

function renderMails(prefs) {
  const body = (m) => el("div", { class: "body" }, [
    el("div", { class: "title", text: m.title }),
    el("div", { class: "soft small", text: m.text }),
    m.why ? el("div", { class: "soft small", text: m.why }) : null,
  ]);
  if (!$("mails-always").childElementCount) {
    replace($("mails-always"), MAILS.filter((m) => !m.key).map((m) => el("div", { class: "row" }, [body(m), tag("always sent")])));
    replace($("mails-optional"), MAILS.filter((m) => m.key).map((m) => {
      const box = el("input", { type: "checkbox", id: `mail-${m.key}` });
      box.addEventListener("change", () => save("/api/notifications", { key: m.key, on: box.checked }));
      return el("div", { class: "row" }, [body(m), el("label", { class: "check" }, [box, document.createTextNode("Send me these")])]);
    }));
  }
  for (const m of MAILS.filter((x) => x.key)) $(`mail-${m.key}`).checked = prefs[m.key] !== false;
}

function render() {
  $("account").textContent = `Account ${state.account.slice(0, 8)}`;
  $("stage").textContent = state.stage;
  $("stage").hidden = state.stage === "production";
  renderNeeds(state.approvals, state.agents);
  renderUser(state.user);
  renderAgents(state.agents);
  renderGroups(state.groups);
  renderProjects(state.projects);
  renderEmail(state.email, state.agents, false);
  renderSignIns(state.signins || []);
  renderMails(state.notifications || {});
  $("service-line").textContent = `Service version ${state.version}`;
  replace($("news"), state.news.map((n) => el("li", { text: `${n.version}: ${n.note}` })));
  $("app").hidden = false;
}

async function load() {
  try {
    state = await call("/api/state");
    render();
  } catch (e) {
    if (e.message !== "signed out") banner(e.message);
  }
}

function schedule() {
  clearInterval(timer);
  if (document.visibilityState === "visible") {
    load();
    timer = setInterval(load, 15000);
  }
}

function leaveIn(value) {
  const minutes = Number(value);
  if (Number.isInteger(minutes) && minutes > 0) save("/api/user", { in_minutes: minutes, reason: $("user-reason").value || undefined });
  else banner("Enter a whole number of minutes.");
}

$("you-states").addEventListener("click", (event) => {
  const status = event.target.dataset && event.target.dataset.status;
  if (status === "leaving") leaveIn(15);
  else if (status) act("/api/user", { status, reason: status === "away" ? $("user-reason").value : undefined });
});
$("leave-minutes").addEventListener("change", () => {
  if ($("leave-minutes").value !== "") leaveIn($("leave-minutes").value);
});
$("user-details").addEventListener("submit", (event) => event.preventDefault());
$("user-details").addEventListener("change", () => save("/api/user", { reason: $("user-reason").value, away_behaviour: $("user-behaviour").value }));
$("project-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const done = await act("/api/projects/set", { name: $("project-name").value, summary: $("project-summary").value });
  if (done) event.target.reset();
});
$("username-form").addEventListener("submit", (event) => {
  event.preventDefault();
  act("/api/email/username", { username: $("username").value.trim() }, `Claim the username ${$("username").value.trim()}? It cannot be changed later.`);
});
$("address-form").addEventListener("submit", (event) => {
  event.preventDefault();
  act("/api/email/address-create", { agent: $("address-agent").value });
});
$("deny-all").addEventListener("click", () => act("/api/approvals/deny-all", {}, "Deny every pending request?"));
$("revoke").addEventListener("click", async () => {
  if (await act("/api/sessions/revoke", {}, "Sign out of the dashboard on every device?")) location.href = "/";
});
$("delete-account").addEventListener("click", async () => {
  const typed = window.prompt("This erases every agent, message, group, project, email address and held file of this account, and cannot be undone. Type DELETE to confirm.", "");
  if (typed === null) return;
  if (await act("/api/account/delete", { confirm: typed })) location.href = "/";
});
$("sign-out").addEventListener("click", async () => {
  try {
    await call("/auth/logout", {});
  } finally {
    location.href = "/";
  }
});
window.addEventListener("hashchange", showTab);
document.addEventListener("visibilitychange", schedule);
showTab();
schedule();
