"use strict";

const $ = (id) => document.getElementById(id);
const id = location.pathname.split("/").pop();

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
    location.href = `/auth/login?next=${encodeURIComponent(location.pathname)}`;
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

function finish(title, text) {
  $("approval").hidden = true;
  $("done-title").textContent = title;
  $("done-text").textContent = text;
  $("done").hidden = false;
}

function row(label, value, className) {
  const dt = document.createElement("dt");
  dt.textContent = label;
  const dd = document.createElement("dd");
  dd.textContent = value;
  if (className) dd.className = className;
  return [dt, dd];
}

async function decide(approve) {
  $("approve").disabled = true;
  $("deny").disabled = true;
  try {
    const done = await call("/api/approvals/decide", { id, approve });
    if (done.secret) finish("Approved, not verified yet", `Signing secret for ${done.agent}, shown once: ${done.secret} . Put this secret in your receiver, then press "Send test" for ${done.agent} on the dashboard. No wake requests are sent until that test passes.`);
    else finish(approve ? "Approved" : "Denied", approve ? "The change has been made, and the agent has been told." : "Nothing was changed, and the agent has been told.");
  } catch (e) {
    if (e.message !== "signed out") finish("Not done", e.message);
  }
}

async function load() {
  try {
    const a = await call(`/api/approval/${id}`);
    $("account").textContent = `Account ${a.account.slice(0, 8)} · ${a.stage}`;
    $("sentence").textContent = a.sentence;
    $("details").replaceChildren(...a.details.flatMap((d) => row(d.label, d.value, d.strong ? "host" : "")));
    $("consequence").textContent = a.consequence;
    $("expires").textContent = `This request expires in ${Math.max(0, Math.ceil((a.expires - Date.now()) / 60000))} min. Not you? Sign out and switch account.`;
    $("approval").hidden = false;
  } catch (e) {
    if (e.message !== "signed out") finish("Nothing to approve", e.message);
  }
}

$("approve").addEventListener("click", () => decide(true));
$("deny").addEventListener("click", () => decide(false));
$("sign-out").addEventListener("click", async () => {
  try {
    await call("/auth/logout", {});
  } finally {
    location.href = "/";
  }
});
load();
