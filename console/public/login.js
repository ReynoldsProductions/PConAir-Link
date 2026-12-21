// Sign-in form: POST /login with the CSRF header, then go to the console. The password never goes in a URL.
const form = document.getElementById('login-form');
const errorEl = document.getElementById('login-error');
const submit = document.getElementById('login-submit');

function show(message) {
  errorEl.textContent = message;
  errorEl.hidden = !message;
}

if (location.protocol !== 'https:') {
  show('Sign-in needs a secure (https://) connection. Open the HTTPS address of this console.');
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  show('');
  submit.disabled = true;
  try {
    const res = await fetch('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-PCL-Request': '1' },
      body: JSON.stringify({ username: form.username.value.trim(), password: form.password.value }),
    });
    const payload = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    if (!res.ok) {
      show(res.status === 429 ? `Too many attempts. Try again in ${res.headers.get('Retry-After') ?? 'a few'} seconds.` : (payload.error || `Sign-in failed (HTTP ${res.status})`));
      form.password.value = '';
      return;
    }
    location.replace('/');
  } catch {
    show('Cannot reach the console. Check the connection and try again.');
  } finally {
    submit.disabled = false;
  }
});
