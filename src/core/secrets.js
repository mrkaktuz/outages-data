/**
 * The repo, its CI logs and the published data are public. GitHub masks a secret
 * in logs only as the whole value, so a proxy's host, login or password on its own
 * would show up. Every part is registered here and cut out of anything we log or
 * publish; in Actions the runner is told to mask it as well.
 */

const MIN_LENGTH = 3;
const hidden = new Set();

export function hideSecret(value) {
  const text = String(value ?? '');
  if (text.length < MIN_LENGTH || hidden.has(text)) return;
  hidden.add(text);
  if (process.env.GITHUB_ACTIONS === 'true') {
    // The runner swallows this line and decodes %XX in it, hence the escaping.
    const escaped = text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
    process.stdout.write(`::add-mask::${escaped}\n`);
  }
}

/** Replace every registered secret in `text` with `***`, longest first. */
export function redact(text) {
  let out = String(text);
  for (const secret of [...hidden].sort((a, b) => b.length - a.length)) out = out.replaceAll(secret, '***');
  return out;
}
