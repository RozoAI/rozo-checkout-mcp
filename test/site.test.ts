import { describe, expect, it } from 'vitest';
import worker from '../src/index';
const get = (path: string, accept = 'text/html', method = 'GET') =>
  worker.fetch(new Request('https://mcp.rozo.ai' + path, { method, headers: { accept } }));
describe('MCP discovery', () => {
  it('keeps the machine routes', async () => {
    expect(await (await get('/', '*/*')).json()).toMatchObject({ mcp: '/mcp', name: 'rozo-checkout-mcp' });
    expect((await get('/mcp', 'text/html;q=0, application/json')).status).toBe(405);
    expect((await get('/mcp', 'text/event-stream')).status).toBe(405);
    expect((await get('/mcp', 'text/html', 'DELETE')).status).toBe(405);
    expect((await get('/mcp', 'text/html', 'OPTIONS')).status).toBe(204);
    expect(await (await get('/', 'text/html', 'HEAD')).text()).toBe('');
  });
  it('shows browser instructions without echoing query data', async () => {
    const res = await get('/mcp?lang=zh&src=private-marker');
    expect(res.headers.get('vary')).toContain('Accept');
    const body = await res.text();
    expect(body).toContain('付款教程');
    expect(body).not.toContain('private-marker');
  });
  it('lists only default tools even with optional features enabled', async () => {
    const html = await (await worker.fetch(new Request('https://mcp.rozo.ai/tools'), {
      EXPOSE_X402_TOOLS: '1', EXPOSE_AGENT_CHECKOUT_TOOLS: '1', EXPOSE_GIFT_TOOLS: '1', EXPOSE_GIFT_ORDER_TOOLS: '1',
    })).text();
    expect(html.match(/<details>/g)).toHaveLength(14);
    expect(html).toContain('payment_status');
    expect(html).not.toMatch(/x402_sign|gift_catalog_search|agent_checkout_request_payment/);
  });
});
