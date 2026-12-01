"use strict";

const $ = (id) => document.getElementById(id);
let state = null;
let timer = null;

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "text") node.textContent = value;
    else if (key === "class") node.className = value;
    else if (key === "on") for (const [name, handler] of Object.entries(value)) node.addEventListener(name, handler);
    else node.setAttribute(key, value);
  }
  for (const child of children) node.append(child);
  return node;
}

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

let savedTimer = null;

// Saves a field the person just changed, and says so briefly.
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
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 1440) return `${Math.round(minutes / 60)} h ago`;
  return `${Math.round(minutes / 1440)} d ago`;
}

function replace(node, children) {
  node.replaceChildren(...children);
}

function renderUser(user) {
  const why = user.reason ? ` (${user.reason})` : "";
  const line = user.state === "available" ? "You are available."
    : user.state === "away" ? `You are away${why}.`
      : `You are leaving in ${user.minutes_until} min${why}.`;
  $("user-line").textContent = `${line} While away, agents: ${user.behaviour}.`;
  if (document.activeElement !== $("user-reason")) $("user-reason").value = user.reason || "";
  if (document.activeElement !== $("user-behaviour")) $("user-behaviour").value = user.behaviour || "";
  $("leave-cancel").hidden = user.state !== "leaving";
}

function renderAgents(agents) {
  $("no-agents").hidden = agents.length > 0;
  $("agents").hidden = agents.length === 0;
  replace($("agents").tBodies[0], agents.map((a) => el("tr", {}, [
    el("td", { class: "name", text: a.name }),
    el("td", { text: a.temporary ? `${a.kind}, temporary` : a.kind }),
    el("td", { text: a.project || "" }),
    el("td", { text: a.needs_user ? `${a.status || ""} · Needs you: ${a.needs_user}` : a.status || "" }),
    el("td", { text: String(a.unread) }),
    el("td", {}, [el("span", { class: `pill ${a.linked ? "on" : ""}`, text: a.wake ? "address" : a.linked ? "linked" : "not linked" })]),
    el("td", { text: ago(a.last_seen) }),
    el("td", {}, [el("button", {
      type: "button", class: "danger", text: "Remove",
      on: { click: () => act("/api/agents/remove", { name: a.name }, `Remove ${a.name} and the messages waiting for it? This cannot be undone.`) },
    })]),
  ])));
  const cloud = agents.filter((a) => a.kind === "cloud");
  const select = $("wake-agent");
  const chosen = select.value;
  replace(select, cloud.map((a) => el("option", { value: a.name, text: a.name })));
  if (cloud.some((a) => a.name === chosen)) select.value = chosen;
  $("wake-form").hidden = cloud.length === 0;
  const withWake = agents.filter((a) => a.wake);
  replace($("wakes"), withWake.length ? withWake.map((a) => el("div", { class: "item" }, [
    el("div", {}, [
      el("strong", { text: a.name }),
      el("small", { text: a.wake.address }),
      el("small", { text: ` ${a.wake.off ? "Turned off after repeated failures." : a.wake.bearer ? "Uses the receiver's key." : a.wake.verified ? "Verified." : "Not verified yet."} ${a.wake.last_at ? `Last request ${ago(a.wake.last_at)}: ${a.wake.last_ok ? "accepted" : "failed"}.` : "No request sent yet."}` }),
    ]),
    el("div", { class: "row-actions" }, [
      el("button", { type: "button", text: "Send test", on: { click: async () => {
        const done = await act("/api/wake/test", { agent: a.name });
        if (done && !done.verified) banner(`The receiver for ${a.name} did not answer with the right proof, so no wake requests will be sent yet.`);
      } } }),
      el("button", { type: "button", class: "danger", text: "Clear", on: { click: () => act("/api/wake/clear", { agent: a.name }, `Stop sending wake requests for ${a.name}?`) } }),
    ]),
  ])) : [el("p", { class: "empty", text: cloud.length ? "No wake address is set." : "No hosted agent is registered. One appears here after it registers with kind cloud." })]);
}

function renderGroups(groups) {
  $("no-groups").hidden = groups.length > 0;
  replace($("groups"), groups.map((g) => el("div", { class: "item" }, [
    el("div", {}, [
      el("strong", { text: `#${g.name}` }),
      el("small", { text: g.topic || "No topic." }),
      el("div", {}, g.members.map((m) => el("span", { class: "pill", text: g.muted.includes(m) ? `${m} (muted)` : m }))),
    ]),
    el("div", { class: "row-actions" }, [
      el("button", { type: "button", text: "Edit topic", on: { click: () => {
        const topic = window.prompt(`Topic for #${g.name}`, g.topic || "");
        if (topic !== null) act("/api/groups/topic", { name: g.name, topic });
      } } }),
      el("button", { type: "button", text: "Remove member", on: { click: () => {
        const agent = window.prompt(`Remove which member from #${g.name}?`, "");
        if (agent) act("/api/groups/remove-member", { name: g.name, agent });
      } } }),
      el("button", { type: "button", class: "danger", text: "Delete", on: { click: () => act("/api/groups/delete", { name: g.name }, `Delete #${g.name} and all its posts? This cannot be undone.`) } }),
    ]),
  ])));
}

function renderProjects(projects) {
  replace($("projects"), projects.length ? projects.map((p) => el("div", { class: "item" }, [
    el("div", {}, [el("strong", { text: p.name }), el("small", { text: p.summary || "No summary." })]),
    el("div", { class: "row-actions" }, [
      el("button", { type: "button", text: "Edit", on: { click: () => {
        $("project-name").value = p.name;
        $("project-summary").value = p.summary || "";
        $("project-summary").focus();
      } } }),
      el("button", { type: "button", class: "danger", text: "Delete", on: { click: () => act("/api/projects/delete", { name: p.name }, `Delete the project ${p.name}?`) } }),
    ]),
  ])) : [el("p", { class: "empty", text: "No projects yet." })]);
}

const lines = (value) => String(value || "").split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);

function listBox(label, values, hint) {
  const box = el("textarea", { rows: "3", spellcheck: "false" });
  box.value = values.join("\n");
  return { box, node: el("label", {}, [document.createTextNode(label), box, el("small", { text: hint })]) };
}

function renderEmail(email, agents) {
  $("username-form").hidden = Boolean(email.username);
  $("address-form").hidden = !email.username;
  const taken = new Set(email.addresses.filter((a) => a.active).map((a) => a.agent.toLowerCase()));
  const free = agents.filter((a) => !taken.has(a.name.toLowerCase()));
  const select = $("address-agent");
  const chosen = select.value;
  replace(select, free.map((a) => el("option", { value: a.name, text: a.name })));
  if (free.some((a) => a.name === chosen)) select.value = chosen;
  if (email.username && !free.length) $("address-form").hidden = true;
  const editing = document.activeElement && document.activeElement.closest && document.activeElement.closest("#addresses");
  if (editing) return;
  replace($("addresses"), email.addresses.map((a) => {
    const senders = listBox("Approved senders", a.senders, "One per line: a full address, or @domain for everyone at that domain.");
    const trusted = listBox("Trusted for attachments", a.attachments_from.filter((x) => !a.agents_from.includes(x)), "Files from these senders can be saved to your computer without asking you each time.");
    const sendTo = listBox("May write to", a.can_send_to, "Full outside addresses only. Your own agents' addresses never need listing.");
    const agentsFrom = listBox("Your other agents' addresses, trusted for attachments", a.agents_from, "Full addresses of this account only. Your agents can always email each other; this adds saving their files without asking you.");
    const perDay = el("input", { type: "number", min: "1", max: "200", value: String(a.sends_per_day) });
    const counts = a.counts || {};
    const refusedTotal = Object.values(counts.refused || {}).reduce((n, v) => n + v, 0);
    const fields = [["senders", senders.box], ["attachments_from", trusted.box], ["send_to", sendTo.box], ["agents_from", agentsFrom.box]];
    for (const [name, box] of fields) {
      box.addEventListener("change", async () => {
        const done = await save("/api/email/settings", { address: a.address, settings: { [name]: lines(box.value) } });
        if (done && done.warnings && done.warnings.length) banner(`Saved. Note: ${done.warnings.join(" ")}`);
      });
    }
    perDay.addEventListener("change", () => save("/api/email/settings", { address: a.address, settings: { send_per_day: Number(perDay.value) || a.sends_per_day } }));
    return el("div", { class: "item" }, [
      el("div", {}, [
        el("strong", { text: a.address }),
        el("small", { text: `${a.active ? `Agent ${a.agent}.` : `Agent ${a.agent} is gone; this address no longer accepts mail.`} ${a.waiting} waiting${a.full ? ", FULL: new mail is turned away" : ""}. Delivered ${counts.delivered || 0}, refused ${refusedTotal}, sent ${counts.sent || 0}. ${a.sends_left_today} of ${a.sends_per_day} sends left today.` }),
        el("div", { class: "stack" }, [senders.node, trusted.node, sendTo.node, agentsFrom.node, el("label", {}, [document.createTextNode("Emails it may send a day"), perDay])]),
      ]),
      el("div", { class: "row-actions" }, [
        el("button", { type: "button", class: "danger", text: "Delete address", on: { click: () => act("/api/email/address-delete", { address: a.address }, `Delete ${a.address}, its waiting mail and held files? This cannot be undone.`) } }),
      ]),
    ]);
  }));
}

function renderSignIns(signins) {
  replace($("signins").tBodies[0], signins.map((s) => el("tr", {}, [
    el("td", { class: "name", text: `${s.label || "Unknown app"}${s.current ? " (this browser)" : ""}` }),
    el("td", { text: s.kind === "dashboard" ? "dashboard" : "app" }),
    el("td", { text: s.place || "unknown" }),
    el("td", { text: ago(s.first_seen) }),
    el("td", { text: ago(s.last_seen) }),
    el("td", { text: s.agents.join(", ") }),
    el("td", {}, [s.revoked ? el("span", { class: "pill", text: "removed" }) : el("button", {
      type: "button", class: "danger", text: "Remove",
      on: { click: async () => {
        const done = await act("/api/signins/revoke", { id: s.id }, `Sign out ${s.label || "this app"}${s.agents.length ? ` and cut off ${s.agents.join(", ")}` : ""}?`);
        if (done && s.current) location.href = "/";
        else if (done && !done.ended_at_provider) banner("Removed here, but the sign-in provider did not confirm. The app is refused by this service from now on.");
      } },
    })]),
  ])));
}

let approvalsShown = "";

function renderApprovals(approvals) {
  $("approvals").hidden = approvals.length === 0;
  const expiry = (a) => `Asked by ${a.requested_by}. Expires in ${Math.max(0, Math.ceil((a.expires - Date.now()) / 60000))} min.`;
  const shown = approvals.map((a) => a.id).join(",");
  if (shown === approvalsShown) {
    for (const a of approvals) {
      const line = document.getElementById(`expires-${a.id}`);
      if (line) line.textContent = expiry(a);
    }
    return;
  }
  approvalsShown = shown;
  setTimeout(() => {
    for (const button of $("approval-list").querySelectorAll("button")) button.disabled = false;
  }, 700);
  replace($("approval-list"), approvals.map((a) => {
    const address = el("input", { type: "url", maxlength: "500", placeholder: "https:// webhook address" });
    const key = el("input", { type: "password", maxlength: "512", autocomplete: "off", placeholder: "its key, as copied" });
    return el("div", { class: "item" }, [
    el("div", {}, [
      el("strong", { text: a.sentence }),
      el("small", { id: `expires-${a.id}`, text: expiry(a) }),
      ...(a.details || []).map((d) => el("small", { class: d.strong ? "strong" : "", text: ` ${d.label}: ${d.value}.` })),
      el("small", { text: ` ${a.consequence || ""}` }),
      ...(a.supply ? [el("div", { class: "stack" }, [address, key])] : []),
    ]),
    el("div", { class: "row-actions" }, [
      el("button", { type: "button", class: "primary", text: "Approve", disabled: "", on: { click: async () => {
        const done = await act("/api/approvals/decide", a.supply ? { id: a.id, approve: true, address: address.value.trim(), key: key.value } : { id: a.id, approve: true });
        if (done && done.secret) {
          $("wake-secret").textContent = `Signing secret for ${done.agent}, shown once: ${done.secret} . Not verified yet: put this secret in your receiver, then press "Send test".`;
          $("wake-secret").hidden = false;
        }
      } } }),
      el("button", { type: "button", class: "danger", text: "Deny", disabled: "", on: { click: () => act("/api/approvals/decide", { id: a.id, approve: false }) } }),
    ]),
    ]);
  }));
}

function render() {
  $("account").textContent = `Account ${state.account.slice(0, 8)} · ${state.stage}`;
  renderApprovals(state.approvals);
  renderUser(state.user);
  renderAgents(state.agents);
  renderGroups(state.groups);
  renderProjects(state.projects);
  renderEmail(state.email, state.agents);
  renderSignIns(state.signins || []);
  $("service-line").textContent = `Service version ${state.version}.`;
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

$("user-form").addEventListener("click", (event) => {
  const status = event.target.dataset && event.target.dataset.status;
  if (status) act("/api/user", { status, reason: status === "away" ? $("user-reason").value : undefined });
});
$("leave-minutes").addEventListener("change", () => {
  if ($("leave-minutes").value === "") return;
  const minutes = Number($("leave-minutes").value);
  if (Number.isInteger(minutes) && minutes > 0) save("/api/user", { in_minutes: minutes, reason: $("user-reason").value || undefined });
  else banner("Enter a whole number of minutes.");
});
$("user-form").addEventListener("submit", (event) => event.preventDefault());
$("leave-cancel").addEventListener("click", () => act("/api/user", { leave_at: "" }));
$("user-details").addEventListener("submit", (event) => event.preventDefault());
$("user-details").addEventListener("change", () => save("/api/user", { reason: $("user-reason").value, away_behaviour: $("user-behaviour").value }));
$("project-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const done = await act("/api/projects/set", { name: $("project-name").value, summary: $("project-summary").value });
  if (done) event.target.reset();
});
$("wake-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const done = await act("/api/wake/set", { agent: $("wake-agent").value, address: $("wake-address").value, key: $("wake-key").value || undefined });
  if (done) $("wake-key").value = "";
  if (done && !done.secret) $("wake-address").value = "";
  if (done && done.secret) {
    $("wake-secret").textContent = `Signing secret for ${done.agent}, shown once: ${done.secret} . Not verified yet: put this secret in your receiver, then press "Send test". The setup guide explains what the receiver must answer.`;
    $("wake-secret").hidden = false;
    $("wake-address").value = "";
  }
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
document.addEventListener("visibilitychange", schedule);
schedule();
