function validUrl(value) {
  const match = /^stuns?:(\[[\da-f:.]+\]|[a-z\d.-]+)(?::(\d+))?$/i.exec(value);
  if (!match) return false;
  const [, host, port] = match;
  if (port && (+port === 0 || +port > 65535)) return false;
  if (!host.startsWith('[')) {
    const domain = host.replace(/\.$/, '');
    if (domain.length > 253 || domain.split('.').some(label =>
      !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))) return false;
    // URL also accepts abbreviated and non-decimal IPv4 forms.
    if (/^[\d.]+$/.test(domain) && !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(domain)) return false;
  }
  try {
    const address = value.slice(value.indexOf(':') + 1);
    const { hostname } = new URL('http://' + address);
    return !!hostname && (!/^[\d.]+$/.test(hostname) || hostname === host);
  } catch {
    return false;
  }
}

export function parseStunUrls(input) {
  const list = Array.isArray(input) ? input : [input];
  return list.flatMap(value => typeof value === 'string' ? value.split(',') : [])
    .map(value => value.trim()).filter(validUrl);
}

export function createIceServers(input) {
  const urls = parseStunUrls(input);
  return urls.length ? [{ urls: urls.length === 1 ? urls[0] : urls }] : [];
}
