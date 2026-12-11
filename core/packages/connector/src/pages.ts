import type { Approval } from "./oauth.js";

// Pages the connector shows on its public address. They never offer a way to approve: the owner
// approves on their own computer, in the setup center or with apps-of-agents claude approve.

const escape = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!,
  );

export function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${escape(title)}</title>
<link rel="stylesheet" href="/assets/style.css"></head>
<body><main>${body}</main></body></html>`;
}

export function consentPage(approval: Approval, ticket: string, redirectOrigin: string): string {
  return page(
    "Approve on your computer",
    `<p class="eyebrow">apps of agents · Claude connector</p>
<h1>Approve on your computer</h1>
<p><strong>${escape(approval.clientName)}</strong> asks to use <strong>${escape(approval.app.name)}</strong> through this connector.</p>
<p>On the computer that runs apps of agents, open the setup center's <strong>Claude</strong> section and approve this code, or run <code>apps-of-agents claude approve ${escape(approval.code)}</code>:</p>
<p class="code">${escape(approval.code)}</p>
<dl><dt>Client</dt><dd>${escape(approval.clientId)}</dd><dt>Returns to</dt><dd>${escape(redirectOrigin)}</dd></dl>
<p>Approving lets ${escape(approval.clientName)} call every ${escape(approval.app.name)} tool as your account until you disconnect it or 30 days pass.</p>
<form id="approval" method="post" action="/authorize">
<input type="hidden" name="ticket" value="${escape(ticket)}">
<button type="submit">Continue after approving</button>
</form>
<p id="status" role="status">Waiting for approval. This request expires in 10 minutes.</p>
<script src="/assets/approval.js" defer></script>`,
  );
}

export function errorPage(reason: string): string {
  const messages: Record<string, string> = {
    invalid_client: "Only Claude can connect here, with its own OAuth client (CIMD).",
    invalid_target: "This connector does not serve the app in that address.",
    invalid_approval: "This request expired or was opened in another browser. Connect again.",
    approval_required: "Approve the code on your computer first, then continue.",
    slow_down: "Too many requests. Wait a minute and connect again.",
    invalid_origin: "Open the connection from Claude again.",
  };
  return page(
    "Cannot connect",
    `<p class="eyebrow">apps of agents · Claude connector</p><h1>Cannot connect</h1>
<p>${escape(messages[reason] ?? "The connection request is not valid. Connect again from Claude.")}</p>`,
  );
}

export const indexPage = page(
  "apps of agents",
  `<p class="eyebrow">apps of agents · Claude connector</p><h1>Claude connector</h1>
<p>Add an app's MCP address from this server to Claude as a custom connector. The owner approves each connection on their own computer.</p>`,
);

export const approvalScript = `'use strict';
const form = document.getElementById('approval');
const status = document.getElementById('status');
const deadline = Date.now() + 600000;
async function poll() {
  if (Date.now() > deadline) { status.textContent = 'This request expired. Connect again from Claude.'; return; }
  try {
    const response = await fetch('/authorize/status', {
      method: 'POST', credentials: 'same-origin', body: new URLSearchParams(new FormData(form)),
    });
    if (!response.ok) { status.textContent = 'This request expired or is no longer available. Connect again from Claude.'; return; }
    const data = await response.json();
    if (data.status === 'approved') { status.textContent = 'Approved. Connecting…'; form.submit(); return; }
    if (data.status === 'denied') { status.textContent = 'Denied. Returning to Claude…'; form.submit(); return; }
  } catch { status.textContent = 'Connection interrupted. Trying again…'; }
  setTimeout(poll, 3000);
}
poll();
`;

export const stylesheet = `:root { color-scheme: light; font-family: system-ui, sans-serif; color: #1f2a24; background: #f4f1ea; }
main { max-width: 34rem; margin: 3rem auto; padding: 2rem; background: #fff; border-radius: 1rem; box-shadow: 0 1px 3px #0002; }
.eyebrow { color: #4d6b5a; font-size: .85rem; margin: 0 0 .5rem; }
h1 { font-size: 1.5rem; margin: 0 0 1rem; }
.code { font: 700 2rem ui-monospace, monospace; letter-spacing: .1em; text-align: center; background: #eef3ee; border-radius: .5rem; padding: .75rem; }
dl { display: grid; grid-template-columns: auto 1fr; gap: .25rem 1rem; font-size: .9rem; }
dt { color: #4d6b5a; } dd { margin: 0; overflow-wrap: anywhere; }
button { font: inherit; padding: .6rem 1rem; border: 0; border-radius: .5rem; background: #245d47; color: #fff; cursor: pointer; }
code { overflow-wrap: anywhere; }
`;
