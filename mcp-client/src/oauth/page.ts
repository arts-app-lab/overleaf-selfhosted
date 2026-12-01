// The sign-in page shown during the OAuth authorize step. Plain HTML, no scripts.

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const STYLE = `
:root{--bg:#f4f5f7;--card:#fff;--fg:#1b1f24;--muted:#5f6b7a;--accent:#138a36;--err:#b42318;--line:#d0d7de}
@media (prefers-color-scheme:dark){:root{--bg:#0f1216;--card:#181c22;--fg:#e6e8eb;--muted:#9aa4b2;--accent:#2fb457;--err:#f97066;--line:#30363d}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;padding:16px}
main{width:100%;max-width:380px;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:28px}
h1{font-size:20px;margin:0 0 6px}p{margin:0 0 16px;color:var(--muted);font-size:14px}
label{display:block;font-size:14px;margin:12px 0 4px}input{width:100%;padding:10px 12px;font:inherit;border:1px solid var(--line);border-radius:8px;background:transparent;color:inherit}
.row{display:flex;gap:8px;margin-top:20px}button{flex:1;padding:10px;font:inherit;border-radius:8px;border:1px solid var(--line);background:transparent;color:inherit;cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600}.err{color:var(--err);font-size:14px;margin:8px 0 0}
code{font-size:13px}`;

export function htmlPage(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;
}

export function loginPage(opts: { request: string; clientName: string; redirectHost: string; email?: string; error?: string }): string {
  return htmlPage(
    "Sign in to Overleaf",
    `<h1>Sign in to Overleaf</h1>
<p><strong>${esc(opts.clientName)}</strong> wants to work on your Overleaf projects as you. After you sign in you go back to <code>${esc(opts.redirectHost)}</code>.</p>
<form method="post" action="authorize">
<input type="hidden" name="request" value="${esc(opts.request)}">
<label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" required value="${esc(opts.email ?? "")}" ${opts.email ? "" : "autofocus"}>
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required ${opts.email ? "autofocus" : ""}>
${opts.error ? `<p class="err" role="alert">${esc(opts.error)}</p>` : ""}
<div class="row"><button type="submit" name="action" value="deny" formnovalidate>Cancel</button><button class="primary" type="submit" name="action" value="allow">Sign in and allow</button></div>
</form>`,
  );
}

export function errorPage(message: string): string {
  return htmlPage("Overleaf sign-in", `<h1>Can't sign in</h1><p>${esc(message)}</p>`);
}
