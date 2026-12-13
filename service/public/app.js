"use strict";

const $ = (id) => document.getElementById(id);
const TABS = ["overview", "devices", "notifications", "account"];
const NEW_PROJECT = " new";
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
let openProject = null;
let dragging = null;
let approvalsShown = "";
let loads = 0;
let forced = false;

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

async function change(path, body, force) {
  try {
    banner("");
    const done = await call(path, body);
    if (!done || !done.leave) await load(force);
    return done;
  } catch (e) {
    if (e.message === "signed out") return null;
    const why = e.message;
    await load(force);
    banner(why);
    return null;
  }
}

function act(path, body, confirmText) {
  if (confirmText && !window.confirm(confirmText)) return Promise.resolve(null);
  return change(path, body, true);
}

async function save(path, body) {
  const done = await change(path, body, false);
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

function confirmRow(a, expiry) {
  const quote = el("pre", { class: "quote", text: a.quote_gone ? "This message was deleted by its sender. It can no longer be confirmed." : "Loading the message…" });
  const decide = (body) => () => act("/api/approvals/decide", { id: a.id, ...body });
  const wait = { "data-wait": "" };
  const yes = a.quote_gone ? [] : a.confirm.window
    ? [
      el("button", { type: "button", class: "primary", text: "Yes, this is me", disabled: "", ...wait, on: { click: decide({ approve: true }) } }),
      el("button", { type: "button", text: "Only this one message", disabled: "", ...wait, on: { click: decide({ approve: true, only: true }) } }),
    ]
    : [el("button", { type: "button", class: "primary", text: "Yes, I asked for this", disabled: "", ...wait, on: { click: decide({ approve: true }) } })];
  const row = el("div", { class: "row stack" }, [
    el("div", { class: "body" }, [
      el("div", { class: "title", text: a.sentence }),
      el("div", { class: "soft small", id: `expires-${a.id}`, text: expiry(a) }),
      el("div", { class: "small strong", text: `What ${a.confirm.from} wrote to ${a.confirm.to}:` }),
      quote,
      a.consequence ? el("div", { class: "soft small", text: a.consequence }) : null,
    ]),
    el("div", { class: "actions" }, [
      ...yes,
      el("button", { type: "button", text: "That was not from me", disabled: "", on: { click: decide({ approve: false }) } }),
    ]),
  ]);
  if (!a.quote_gone) {
    call(`/api/approval/${a.id}`).then((full) => {
      quote.textContent = full.quote_gone ? "This message was deleted by its sender. It can no longer be confirmed." : full.quote || "";
      for (const button of row.querySelectorAll("button[data-wait]")) {
        button.removeAttribute("data-wait");
        button.disabled = false;
      }
    }).catch(() => {
      quote.textContent = "The message could not be loaded, so it cannot be confirmed from here. Reload the page.";
    });
  }
  return row;
}

function renderVouches(vouches) {
  $("vouches").hidden = vouches.length === 0;
  replace($("vouch-list"), vouches.map((v) => el("div", { class: "row" }, [
    el("div", { class: "body" }, [
      el("div", { class: "title", text: `You are vouching for ${v.from} to ${v.to}` }),
      el("div", { class: "soft small", text: `For ${Math.max(1, Math.ceil((v.until - Date.now()) / 60000))} more min, what ${v.from} sends ${v.to} is marked as vouched for by you without you reading it.` }),
    ]),
    el("button", { type: "button", text: "End now", on: { click: () => act("/api/vouches/end", { from: v.from, to: v.to }) } }),
  ])));
}

function renderNewSenders(senders) {
  $("new-senders").hidden = senders.length === 0;
  replace($("new-sender-list"), senders.map((s) => el("div", { class: "row" }, [
    el("div", { class: "body" }, [
      el("div", { class: "title", text: `${s.from} wrote to ${s.agent}` }),
      el("div", { class: "soft small", text: `${s.count} ${s.count === 1 ? "email" : "emails"} to ${s.address}, the latest ${ago(s.last)} ago.` }),
    ]),
    el("button", { type: "button", text: "Approve sender", on: { click: () => act("/api/email/approve-sender", { address: s.address, sender: s.from }, `Approve ${s.from} to write to ${s.agent}? Their mail will arrive as from an approved sender.`) } }),
  ])));
}

function approvalRow(a, expiry) {
  if (a.confirm) return confirmRow(a, expiry);
  const address = el("input", { type: "url", maxlength: "500", placeholder: "https:// webhook address", "aria-label": "Webhook address" });
  const key = el("input", { type: "password", maxlength: "512", autocomplete: "off", placeholder: "its key, as copied", "aria-label": "Webhook key" });
  const details = (a.details || []).map((d) => `${d.label}: ${d.value}`).join(" · ");
  return el("div", { class: "row stack" }, [
    el("div", { class: "body" }, [
      el("div", { class: "title", text: a.sentence }),
      el("div", { class: "soft small", id: `expires-${a.id}`, text: expiry(a) }),
      details ? el("div", { class: "small strong", text: details }) : null,
      a.consequence ? el("div", { class: "soft small", text: a.consequence }) : null,
      a.supply ? el("div", { class: "fields" }, [el("label", { class: "field" }, [address]), el("label", { class: "field" }, [key])]) : null,
    ]),
    el("div", { class: "actions" }, [
    el("button", { type: "button", class: "primary", text: "Approve", disabled: "", on: { click: async () => {
      showSecret(await act("/api/approvals/decide", a.supply ? { id: a.id, approve: true, address: address.value.trim(), key: key.value } : { id: a.id, approve: true }));
    } } }),
    el("button", { type: "button", text: "Deny", disabled: "", on: { click: () => act("/api/approvals/decide", { id: a.id, approve: false }) } }),
    ]),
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
    for (const button of $("approval-list").querySelectorAll("button:not([data-wait])")) button.disabled = false;
  }, 700);
  replace($("approval-list"), approvals.map((a) => approvalRow(a, expiry)));
}

function wakeLine(a) {
  if (!a.wake) return "No wake address is set, so it sees mail only when it checks.";
  const proof = a.wake.off ? "Turned off after repeated failures." : a.wake.bearer ? "Uses the receiver's key." : a.wake.verified ? "Verified." : "Not verified yet.";
  const last = a.wake.last_at ? `Last request ${ago(a.wake.last_at)} ago: ${a.wake.last_ok ? "accepted" : "failed"}.` : "No request sent yet.";
  return `Woken through ${a.wake.address}. ${proof} ${last}`;
}

function wakeControls(a) {
  const address = el("input", { type: "url", maxlength: "500", placeholder: "https://", "data-keep": `wake-address ${a.name}` });
  const key = el("input", { type: "password", maxlength: "512", autocomplete: "off", placeholder: "Only for a webhook that takes a bearer key", "data-keep": `wake-key ${a.name}` });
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
  return [el("div", { class: "strong small", text: "Waking" }), el("div", { class: "soft small", text: wakeLine(a) }), el("div", { class: "fields" }, controls)];
}

function listBox(label, values, hint, keep) {
  const box = el("textarea", { rows: "2", spellcheck: "false", "data-keep": keep, text: values.join(String.fromCharCode(10)) });
  return { box, node: el("label", { class: "field" }, [document.createTextNode(label), box, el("span", { text: hint })]) };
}

function emailControls(a, mail) {
  const head = el("div", { class: "strong small", text: "Email" });
  if (!state.email.username) {
    const username = el("input", { maxlength: "30", pattern: "[a-z0-9]{3,30}", "aria-label": "Username", "data-keep": "username" });
    return [head,
      el("div", { class: "soft small", text: "Choose a username first. It is part of every address your agents get, and it cannot be changed. 3 to 30 lower-case letters and digits." }),
      el("div", { class: "fields" }, [
        el("label", { class: "field" }, [document.createTextNode("Username"), username]),
        el("button", { type: "button", class: "primary", text: "Claim", on: { click: () => {
          const wanted = username.value.trim();
          if (wanted) act("/api/email/username", { username: wanted }, `Claim the username ${wanted}? It cannot be changed later.`);
        } } }),
      ]),
    ];
  }
  if (!mail) {
    return [head, el("div", { class: "fields" }, [
      el("span", { class: "soft small grow", text: `${a.name} has no email address. Your agents can always email each other once they have one; outside mail arrives marked unapproved until you approve its sender.` }),
      el("button", { type: "button", text: "Create email address", on: { click: () => act("/api/email/address-create", { agent: a.name }) } }),
    ])];
  }
  const outside = mail.attachments_from.filter((x) => !mail.agents_from.includes(x));
  const counts = mail.counts || {};
  const senders = listBox("Approved senders", mail.senders, "One per line: a full address, or @domain.", `senders ${mail.address}`);
  const sendTo = listBox("May write to", mail.can_send_to, "Full outside addresses, one per line.", `send-to ${mail.address}`);
  const trusted = listBox("Save attachments without asking from", outside, "Your own agents are always trusted.", `trusted ${mail.address}`);
  const perDay = el("input", { type: "number", min: "1", max: "200", value: String(mail.sends_per_day), "data-keep": `per-day ${mail.address}` });
  for (const [name, box] of [["senders", senders.box], ["send_to", sendTo.box], ["attachments_from", trusted.box]]) {
    box.addEventListener("change", async () => {
      const done = await save("/api/email/settings", { address: mail.address, settings: { [name]: lines(box.value) } });
      if (done && done.warnings && done.warnings.length) banner(`Saved. Note: ${done.warnings.join(" ")}`);
    });
  }
  perDay.addEventListener("change", () => save("/api/email/settings", { address: mail.address, settings: { send_per_day: Number(perDay.value) || mail.sends_per_day } }));
  const refused = Object.values(counts.refused || {}).reduce((n, v) => n + v, 0);
  const facts = [mail.full ? "full: new mail is turned away" : mail.waiting ? `${mail.waiting} waiting` : null, `${mail.sends_left_today} of ${mail.sends_per_day} sends left today`,
    `delivered ${counts.delivered || 0}`, `refused ${refused}`, `sent ${counts.sent || 0}`];
  return [head,
    el("div", { class: "soft small", text: `${mail.address} · ${facts.filter(Boolean).join(" · ")}` }),
    el("div", { class: "fields" }, [senders.node, sendTo.node, trusted.node]),
    el("div", { class: "fields" }, [
      el("label", { class: "field narrow" }, [document.createTextNode("Sends a day"), perDay]),
      el("span", { class: "grow" }),
      el("button", { type: "button", class: "danger", text: "Delete address", on: { click: () => act("/api/email/address-delete", { address: mail.address }, `Delete ${mail.address}, its waiting mail and held files? This cannot be undone.`) } }),
    ]),
  ];
}

function agentPanel(a, mail, from) {
  const where = [
    from ? `Registered from ${from.label || "an unknown app"}` : "No sign-in on record",
    from ? from.place || "location unknown" : null,
    a.kind === "cloud" ? "hosted" : "on a computer",
    `last seen ${seen(a.last_seen)}`,
  ];
  return el("div", { class: "panel stack" }, [
    el("div", { class: "soft small", text: where.filter(Boolean).join(" · ") }),
    ...emailControls(a, mail),
    ...(a.kind === "cloud" ? wakeControls(a) : []),
    el("div", { class: "fields" }, [
      el("span", { class: "grow" }),
      el("button", { type: "button", class: "danger", text: `Remove ${a.name}`, on: {
        click: () => act("/api/agents/remove", { name: a.name }, `Remove ${a.name} and the messages waiting for it? This cannot be undone.`),
      } }),
    ]),
  ]);
}

function agentRow(a, mail, from) {
  const open = openAgent === a.name;
  const toggle = () => {
    openAgent = open ? null : a.name;
    renderAgents(true);
  };
  return el("div", { class: "row agent", draggable: String(!open), on: {
    click: (event) => {
      if (!event.target.closest(".panel, button, a, input, select, textarea")) toggle();
    },
    dragstart: (event) => {
      dragging = a;
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", a.name);
    },
    dragend: () => {
      dragging = null;
      for (const zone of document.querySelectorAll(".group.drop")) zone.classList.remove("drop");
      renderAgents(false);
    },
  } }, [
    el("span", { class: a.linked ? "dot" : "dot off", role: "img", "aria-label": a.linked ? "Linked" : "Not linked" }),
    el("div", { class: "body" }, [
      el("div", { class: "title" }, [
        el("span", { text: a.name }),
        mail ? el("span", { class: "count", text: mail.address }) : null,
        a.needs_user ? tag("waiting on you", "warn") : null,
        a.kind === "cloud" ? tag("hosted") : null,
        a.temporary ? tag("temporary") : null,
        a.unread ? el("span", { class: "count", text: `${a.unread} unread` }) : null,
      ]),
      el("div", { class: "soft small", text: `${a.status || "No status set"}${a.linked ? "" : " · not linked, sees mail only when it checks"}` }),
    ]),
    el("span", { class: "soft small", text: ago(a.last_seen) }),
    el("button", { type: "button", class: "more", text: open ? "×" : "⋯", "aria-label": `${open ? "Close" : "Open"} ${a.name}`, "aria-expanded": String(open), on: { click: toggle } }),
    open ? agentPanel(a, mail, from) : null,
  ]);
}

function projectPanel(p) {
  const keep = `project ${p ? p.name : NEW_PROJECT}`;
  const name = el("input", { maxlength: "64", value: p ? p.name : "", "data-keep": `${keep} name` });
  const location = el("input", { maxlength: "300", value: p && p.location ? p.location : "", placeholder: "github.com/you/repository, or a folder path", "data-keep": `${keep} location` });
  const summary = el("input", { maxlength: "500", value: p && p.summary ? p.summary : "", "data-keep": `${keep} summary` });
  const close = () => {
    openProject = null;
    renderAgents(true);
  };
  return el("div", { class: "panel stack" }, [
    el("div", { class: "fields" }, [
      el("label", { class: "field" }, [document.createTextNode("Name"), name]),
      el("label", { class: "field wide" }, [document.createTextNode("Repository"), location]),
      el("label", { class: "field wide" }, [document.createTextNode("Summary for your agents"), summary]),
    ]),
    el("div", { class: "soft small", text: "An agent that registers from this repository joins this project. Enter its repository address, or a folder path when the project is not under version control." }),
    el("div", { class: "fields" }, [
      el("button", { type: "button", class: "primary", text: p ? "Save" : "Create project", on: { click: async () => {
        const wanted = name.value.trim();
        const body = { name: p ? p.name : wanted, location: location.value.trim(), summary: summary.value.trim() };
        const done = await act("/api/projects/set", p ? { ...body, rename: wanted } : body);
        if (done) close();
      } } }),
      el("button", { type: "button", text: "Cancel", on: { click: close } }),
      el("span", { class: "grow" }),
      p ? el("button", { type: "button", class: "danger", text: "Delete project", on: { click: async () => {
        const done = await act("/api/projects/delete", { name: p.name }, `Delete the project ${p.name}? Its agents are kept and move to No project.`);
        if (done) close();
      } } }) : null,
    ]),
  ]);
}

function projectGroup(p, list, mails, froms) {
  const name = p ? p.name : null;
  const open = p && openProject === p.name;
  return el("div", { class: "group", on: {
    dragover: (event) => {
      if (!dragging) return;
      event.preventDefault();
      event.currentTarget.classList.add("drop");
    },
    dragleave: (event) => {
      if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.classList.remove("drop");
    },
    drop: (event) => {
      event.preventDefault();
      event.currentTarget.classList.remove("drop");
      const moved = dragging;
      dragging = null;
      if (moved && (moved.project || null) !== name) act("/api/agents/move", { name: moved.name, project: name });
    },
  } }, [
    el("div", { class: "group-head" }, [
      el("div", { class: "body" }, [
        el("div", { class: "title" }, [el("span", { text: p ? p.name : "No project" }), el("span", { class: "count", text: list.length === 1 ? "1 agent" : `${list.length} agents` })]),
        p ? el("div", { class: "soft small", text: [p.location || "No repository set", p.summary].filter(Boolean).join(" · ") }) : null,
      ]),
      p ? el("button", { type: "button", text: open ? "Close" : "Edit", "aria-expanded": String(Boolean(open)), on: { click: () => {
        openProject = open ? null : p.name;
        renderAgents(true);
      } } }) : null,
    ]),
    open ? projectPanel(p) : null,
    ...list.map((a) => agentRow(a, mails.get(a.name.toLowerCase()), froms.get(a.name.toLowerCase()))),
    list.length ? null : el("p", { class: "soft small empty", text: "No agents here. Drag one in." }),
  ]);
}

function renderAgents(force) {
  const { agents, projects } = state;
  $("no-agents").hidden = agents.length > 0;
  $("agents-count").textContent = agents.length ? `${agents.length} registered · ${agents.filter((a) => a.linked).length} linked` : "";
  if (!force && (dragging || openProject !== null || typing("agents"))) return;
  if (openProject !== NEW_PROJECT && !projects.some((p) => p.name === openProject)) openProject = null;
  if (!agents.some((a) => a.name === openAgent)) openAgent = null;
  const mails = new Map(state.email.addresses.filter((m) => m.active).map((m) => [m.agent.toLowerCase(), m]));
  const froms = new Map();
  for (const s of state.signins || []) for (const held of s.agents) froms.set(held.toLowerCase(), s);
  const known = new Set(projects.map((p) => p.name.toLowerCase()));
  const loose = agents.filter((a) => !a.project || !known.has(a.project.toLowerCase()));
  const kept = new Map([...$("agents").querySelectorAll("[data-keep]")].filter((node) => node.value !== node.defaultValue).map((node) => [node.dataset.keep, node.value]));
  const focused = within("agents") ? document.activeElement.dataset.keep : null;
  replace($("agents"), [
    openProject === NEW_PROJECT ? projectPanel(null) : null,
    ...projects.map((p) => projectGroup(p, agents.filter((a) => a.project && a.project.toLowerCase() === p.name.toLowerCase()), mails, froms)),
    loose.length || (projects.length && agents.length) ? projectGroup(null, loose, mails, froms) : null,
  ]);
  for (const node of $("agents").querySelectorAll("[data-keep]")) {
    if (kept.has(node.dataset.keep)) node.value = kept.get(node.dataset.keep);
    if (focused && node.dataset.keep === focused) node.focus();
  }
}

function renderOrphans(email) {
  const gone = email.addresses.filter((m) => !m.active);
  $("orphans-card").hidden = gone.length === 0;
  replace($("orphans"), gone.map((m) => el("div", { class: "row" }, [
    el("div", { class: "body" }, [
      el("div", { class: "title", text: m.address }),
      el("div", { class: "soft small", text: `${m.agent} is gone, so this address no longer accepts mail.` }),
    ]),
    el("button", { type: "button", class: "danger", text: "Delete address", on: { click: () => act("/api/email/address-delete", { address: m.address }, `Delete ${m.address}, its waiting mail and held files? This cannot be undone.`) } }),
  ])));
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
      if (done && s.current) location.href = done.leave || "/";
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

function render(force) {
  $("account").textContent = `Account ${state.account.slice(0, 8)}`;
  $("stage").textContent = state.stage;
  $("stage").hidden = state.stage === "production";
  renderNeeds(state.approvals, state.agents);
  renderVouches(state.vouches || []);
  renderNewSenders((state.email && state.email.new_senders) || []);
  renderUser(state.user);
  renderAgents(force === true);
  renderOrphans(state.email);
  renderGroups(state.groups);
  renderSignIns(state.signins || []);
  renderMails(state.notifications || {});
  $("service-line").textContent = `Service version ${state.version}`;
  replace($("news"), state.news.map((n) => el("li", { text: `${n.version}: ${n.note}` })));
  $("app").hidden = false;
}

async function load(force) {
  const mine = ++loads;
  if (force === true) forced = true;
  try {
    const fresh = await call("/api/state");
    if (mine !== loads) return;
    state = fresh;
    const all = forced;
    forced = false;
    render(all);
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
$("new-project").addEventListener("click", () => {
  openProject = openProject === NEW_PROJECT ? null : NEW_PROJECT;
  renderAgents(true);
});
$("deny-all").addEventListener("click", () => act("/api/approvals/deny-all", {}, "Deny every pending request?"));
$("revoke").addEventListener("click", async () => {
  const done = await act("/api/sessions/revoke", {}, "Sign out of the dashboard on every device?");
  if (done) location.href = done.leave || "/";
});
$("delete-account").addEventListener("click", async () => {
  const typed = window.prompt("This erases every agent, message, group, project, email address and held file of this account, and cannot be undone. Type DELETE to confirm.", "");
  if (typed === null) return;
  try {
    banner("");
    const done = await call("/api/account/delete", { confirm: typed });
    if (done && done.sign_in_kept) window.alert(done.sign_in_kept);
    location.href = (done && done.leave) || "/";
  } catch (e) {
    banner(e.message);
  }
});
$("sign-out").addEventListener("click", async () => {
  let leave = "/";
  try {
    leave = (await call("/auth/logout", {})).leave || "/";
  } finally {
    location.href = leave;
  }
});
window.addEventListener("hashchange", showTab);
document.addEventListener("visibilitychange", schedule);
showTab();
schedule();
