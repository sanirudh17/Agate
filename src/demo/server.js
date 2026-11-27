import { createServer } from "node:http";

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Acme Cloud — Get started</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh;
    font-family: ui-sans-serif, -apple-system, "Segoe UI", system-ui, sans-serif;
    background: radial-gradient(1200px 600px at 15% -10%, #ede9fe 0%, transparent 60%),
                radial-gradient(900px 500px at 100% 0%, #cffafe 0%, transparent 55%),
                #f8fafc;
    color: #0f172a;
    display: grid; place-items: center; padding: 32px;
  }
  .card {
    width: 100%; max-width: 560px; background: #fff; border: 1px solid #e2e8f0;
    border-radius: 20px; padding: 32px;
    box-shadow: 0 24px 70px -30px rgba(15, 23, 42, 0.35);
  }
  .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; letter-spacing: -0.01em; }
  .mark { width: 30px; height: 30px; border-radius: 9px; background: linear-gradient(135deg, #7c3aed, #06b6d4); }
  h1 { font-size: 28px; line-height: 1.15; margin: 22px 0 6px; letter-spacing: -0.02em; }
  .sub { margin: 0 0 24px; color: #475569; font-size: 15px; }
  label { display: block; font-size: 13px; font-weight: 600; margin: 0 0 6px; color: #334155; }
  .field { margin-bottom: 16px; }
  input, select, textarea {
    width: 100%; padding: 11px 12px; font: inherit; font-size: 14px; color: #0f172a;
    background: #fff; border: 1px solid #cbd5e1; border-radius: 10px; outline: none;
  }
  input:focus, select:focus, textarea:focus { border-color: #7c3aed; box-shadow: 0 0 0 3px rgba(124, 58, 237, 0.15); }
  textarea { min-height: 84px; resize: vertical; }
  .row { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
  .check { display: flex; align-items: flex-start; gap: 9px; font-size: 13px; color: #475569; margin: 18px 0 20px; }
  .check input { width: 16px; height: 16px; margin-top: 2px; }
  button.primary {
    width: 100%; border: 0; border-radius: 11px; padding: 13px 16px; cursor: pointer;
    font: inherit; font-weight: 650; font-size: 15px; color: #fff;
    background: linear-gradient(135deg, #7c3aed, #2563eb);
    box-shadow: 0 12px 30px -12px rgba(37, 99, 235, 0.7);
  }
  button.primary:hover { filter: brightness(1.06); }
  .fine { margin: 14px 0 0; text-align: center; font-size: 12px; color: #94a3b8; }
  .success { text-align: center; padding: 12px 0 4px; }
  .success .mark { margin: 0 auto 18px; width: 46px; height: 46px; border-radius: 14px; }
  .success h1 { margin-top: 0; }
  .success p { color: #475569; margin: 8px 0 22px; }
  .pill { display: inline-block; padding: 6px 12px; border-radius: 999px; background: #ecfdf5; color: #047857; font-size: 12px; font-weight: 650; }
</style>
</head>
<body>
  <main class="card" id="app">
    <div class="brand"><div class="mark"></div> Acme Cloud</div>
    <h1>Create your workspace</h1>
    <p class="sub">Start free. Invite your team in under a minute.</p>

    <form id="signup" novalidate>
      <div class="field">
        <label for="name">Full name</label>
        <input id="name" name="name" type="text" placeholder="Ada Lovelace" autocomplete="name" required />
      </div>
      <div class="field">
        <label for="email">Work email</label>
        <input id="email" name="email" type="email" placeholder="you@company.com" autocomplete="email" required />
      </div>
      <div class="row">
        <div class="field">
          <label for="company">Company</label>
          <input id="company" name="company" type="text" placeholder="Acme Inc." />
        </div>
        <div class="field">
          <label for="team">Team size</label>
          <select id="team" name="team">
            <option value="">Choose a team size</option>
            <option value="1-10">1–10 people</option>
            <option value="11-50">11–50 people</option>
            <option value="51-200">51–200 people</option>
            <option value="201+">201+ people</option>
          </select>
        </div>
      </div>
      <div class="field">
        <label for="message">What are you building?</label>
        <textarea id="message" name="message" placeholder="A browser agent, probably."></textarea>
      </div>
      <label class="check">
        <input id="terms" name="terms" type="checkbox" />
        <span>I agree to the Terms of Service and Privacy Policy.</span>
      </label>
      <button class="primary" id="submit" type="submit">Create my account</button>
      <p class="fine">No credit card required.</p>
    </form>
  </main>

  <script>
    const form = document.getElementById('signup');
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const name = document.getElementById('name').value.trim() || 'there';
      const email = document.getElementById('email').value.trim();
      const team = document.getElementById('team').value;
      document.getElementById('app').innerHTML =
        '<div class="success">' +
          '<div class="mark"></div>' +
          '<h1>Welcome aboard, ' + escapeHtml(name) + '!</h1>' +
          '<p>Your workspace is ready' + (team ? ' for a team of ' + escapeHtml(team) : '') + '.</p>' +
          '<span class="pill" id="status">Account created</span>' +
          '<p class="fine">A confirmation was sent to ' + escapeHtml(email || 'your inbox') + '.</p>' +
        '</div>';
      window.__signupComplete = { name, email, team };
    });

    function escapeHtml(value) {
      return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }
  </script>
</body>
</html>`;

export function startDemoServer({ port = 0, host = "127.0.0.1" } = {}) {
  return new Promise((resolve, reject) => {
    const server = createServer((request, response) => {
      if (request.url === "/favicon.ico") {
        response.writeHead(204).end();
        return;
      }
      if (request.url === "/health") {
        response.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
        return;
      }
      response.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(PAGE);
    });

    server.on("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      resolve({
        server,
        port: address.port,
        url: `http://${host}:${address.port}/`,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}
