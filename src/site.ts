import en from './locales/en.json';
import zh from './locales/zh.json';
import tw from './locales/zh-TW.json';
import ru from './locales/ru.json';
import ja from './locales/ja.json';
import ko from './locales/ko.json';
import id from './locales/id.json';
import es from './locales/es.json';
import { SERVER_NAME, VERSION } from './version';

const locales: Record<string, typeof en> = { en, zh, ru, ko, ja, id, 'zh-TW': tw, es };
const origin = 'https://mcp.rozo.ai';
const repo = 'https://github.com/RozoAI/rozo-checkout-mcp';
const examples: [string, string][] = [
  ['OpenRouter', 'USDT · BNB Chain'],
  ['Venice.ai', 'USDC · Solana'],
  ['Porkbun', 'USDT · TRON'],
  ['OpenRouter', 'Bitcoin · Lightning'],
];
export const metadata = {
  name: SERVER_NAME, version: VERSION, mcp: '/mcp', docs: repo,
  custody: 'none: this server never holds keys or funds',
  display_name: 'ROZO Checkout', website: 'https://checkout.rozo.ai',
  description: 'Explore crypto payment options for OpenRouter, Venice.ai and Porkbun, quote invoices and track payments from an AI assistant.',
  endpoint: origin + '/mcp', transport: 'streamable-http', tools: origin + '/tools',
  examples: examples.map(([service, pair]) => en.ask.replace('{service}', service).replace('{asset}', pair.replace(' · ', ' on '))),
  cli: 'https://github.com/RozoAI/rozo-checkout-skill',
  clawhub: 'https://clawhub.ai/shawnmuggle/rozo-checkout',
  privacy: 'https://docs.rozo.ai/company/privacy-policy',
  terms: 'https://docs.rozo.ai/company/terms-of-service',
};

function language(req: Request) {
  const chosen = new URL(req.url).searchParams.get('lang');
  if (chosen && Object.hasOwn(locales, chosen)) return chosen;
  for (const part of (req.headers.get('accept-language') || '').split(',')) {
    const tag = part.trim().split(';')[0]!.toLowerCase();
    if (/^zh-(tw|hk|hant)/.test(tag)) return 'zh-TW';
    const key = tag.split('-')[0]!;
    if (Object.hasOwn(locales, key)) return key;
  }
  return 'en';
}

type Tool = {
  name: string;
  description: string;
  inputSchema: { properties?: Record<string, unknown>; required?: string[] };
  annotations?: { readOnlyHint?: boolean };
};
function escapeText(s: string) {
  return s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function directory(tools: Tool[], t: typeof en) {
  return tools.map(({ name, description, inputSchema, annotations }) => {
    const params = Object.keys(inputSchema.properties ?? {}).map(key =>
      escapeText(key) + (inputSchema.required?.includes(key) ? '*' : ''));
    return `<details><summary><code>${escapeText(name)}</code><small>${annotations?.readOnlyHint ? t.read : t.write}</small></summary>
      <p lang="en">${escapeText(description)}</p>
      <strong>${t.params}</strong> <code>${params.join(', ') || '∅'}</code></details>`;
  }).join('');
}

export function wantsPage(req: Request) {
  return (req.headers.get('accept') ?? '').split(',').some(item => {
    const [type, ...params] = item.toLowerCase().split(';');
    return type?.trim() === 'text/html' && !params.some(p => /^q=0(?:\.0*)?$/.test(p.trim()));
  });
}

export async function page(req: Request, list: (request: Request) => Promise<Response>) {
  const lang = language(req);
  const t = locales[lang]!;
  const path = new URL(req.url).pathname;
  const catalog = path === '/tools';
  const canonical = catalog ? '/tools' : '/';
  const copy = `<button type="button" aria-live="polite" data-done="${t.copied}">${t.copy}</button>`;
  let content: string;
  if (catalog) {
    // Only list the default public tools. Never forward the visitor's credentials or flags.
    const response = await list(new Request(metadata.endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }));
    const { result } = await response.json<{ result: { tools: Tool[] } }>();
    content = `<h1>${t.tools} <sup>${result.tools.length}</sup></h1>${directory(result.tools, t)}`;
  } else {
    content = `<section><div><h1>${t.headline}</h1><p>${t.intro}</p>
      <a class="cta" href="https://checkout.rozo.ai">ROZO Checkout ↗</a></div>
      <article><h2>${t.connect}</h2><p>${t.setup}</p>
      <div class="row"><code>${metadata.endpoint}</code>${copy}</div>
      <a href="${repo}#claude-code">Claude Code ↗</a> · <a href="${repo}#cursor">Cursor ↗</a> · <a href="${metadata.cli}">CLI ↗</a></article></section>
      <h2>${t.examples}</h2><div class="grid">${examples.map(([service, pair]) => {
        const asset = lang === 'en' ? pair.replace(' · ', ' on ') : pair;
        return `<div class="row"><span>${t.ask.replace('{service}', service).replace('{asset}', asset)}</span>${copy}</div>`;
      }).join('')}</div>
      <nav><a href="/tools?lang=${lang}">${t.tools} →</a>
      <a href="https://checkout.rozo.ai/blog/pay-openrouter-with-bnbchain">${t.guide} ↗</a></nav>`;
  }
  const title = 'ROZO Checkout MCP | ' + (catalog ? t.tools : t.headline);
  const html = `<!doctype html><html lang="${lang}"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${title}</title><meta name="description" content="${t.intro}">
    <link rel="canonical" href="${origin}${canonical}">
    <link rel="icon" href="/favicon.ico"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
    <link rel="stylesheet" href="/site.css"><script src="/site.js" defer></script></head>
    <body><header><a href="/?lang=${lang}"><img src="/logo.png" alt="" width="36" height="34">ROZO Checkout</a>
    <select aria-label="Language" data-page="${canonical}">${Object.entries(locales).map(([key, value]) =>
      `<option value="${key}"${key === lang ? ' selected' : ''}>${value.language}</option>`).join('')}</select></header>
    <main><div class="label">MCP &nbsp; / &nbsp; v${VERSION}</div>${content}</main>
    <footer><a href="${repo}">${t.docs} ↗</a><a href="${metadata.clawhub}">ClawHub ↗</a>
    <a href="${metadata.privacy}">${t.privacy}</a><a href="${metadata.terms}">${t.terms}</a></footer></body></html>`;
  return new Response(req.method === 'HEAD' ? null : html, { headers: {
    'content-type': 'text/html; charset=utf-8', vary: 'Accept, Accept-Language',
    'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  } });
}
