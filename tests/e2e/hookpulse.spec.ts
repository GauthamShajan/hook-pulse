import { expect, type Locator, type Page } from '@playwright/test';
import { WebSocket } from 'ws';
import { createEndpoint, test, type HookPulseApp } from './app';

const BODY = JSON.stringify({ event: 'payment.captured', amount: 49900 });

async function sendWebhook(app: HookPulseApp, path = '/webhook/razorpay'): Promise<void> {
  const response = await fetch(`${app.sinkUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-razorpay-signature': 'test_sig' },
    body: BODY,
  });
  expect(response.status).toBe(200);
}

/** Rows of the request log. The method menu has options too, so look inside the list. */
function requestRows(page: Page, options?: { name?: RegExp; selected?: boolean }): Locator {
  return page.getByRole('listbox').getByRole('option', options);
}

async function replayFirstEvent(page: Page, targetUrl: string): Promise<void> {
  await page.getByText('/webhook/razorpay').first().click();
  await page.getByLabel('Target URL').fill(targetUrl);
  await page.getByRole('button', { name: 'Replay', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Replay 1 added to the queue');
}

test('shows a captured webhook and its full payload', async ({ app }) => {
  await sendWebhook(app);
  await app.page.getByText('/webhook/razorpay').click();

  await expect(app.page.getByRole('heading', { name: 'Request 1' })).toBeVisible();
  await expect(app.page.getByText('"amount": 49900')).toBeVisible();
  await app.page.getByRole('tab', { name: /^Headers/ }).click();
  const signature = app.page.getByRole('tabpanel').locator('div', { hasText: 'x-razorpay-signature' });
  await expect(signature.getByText('test_sig')).toBeVisible();
});

test('pauses the live log while the user scrolls, then catches up', async ({ app }) => {
  await Promise.all(Array.from({ length: 80 }, (_, i) => sendWebhook(app, `/first/${i}`)));
  await expect(app.page.getByText('80 stored')).toBeVisible();

  await app.page.getByText('/first/').first().hover();
  await app.page.mouse.wheel(0, 600);
  await expect(app.page.getByRole('button', { name: 'Resume log' })).toBeVisible();

  await sendWebhook(app, '/while-paused');
  const resume = app.page.getByRole('button', { name: 'Show 1 new request' });
  await expect(resume).toBeVisible();
  await expect(app.page.getByText('/while-paused')).toHaveCount(0);

  await resume.click();
  await expect(app.page.getByText('/while-paused')).toBeVisible();
  await expect(app.page.getByRole('button', { name: 'Pause log' })).toBeVisible();
});

test('guides a new user from an empty log to a first request', async ({ app }) => {
  await expect(app.page.getByRole('heading', { name: 'No requests yet' })).toBeVisible();
  await app.page.getByRole('button', { name: 'Copy address' }).click();
  await expect(app.page.getByRole('button', { name: 'Copied' })).toBeVisible();

  await app.page.getByRole('button', { name: 'Send a test request' }).click();
  await requestRows(app.page, { name: /POST \/test/ }).click();
  await expect(app.page.getByRole('tabpanel')).toContainText('"Sent from HookPulse"');
});

test('searches stored requests and filters new ones as they arrive', async ({ app }) => {
  // More than one page, so the match can only come from the database
  await sendWebhook(app, '/order_paid');
  await Promise.all(Array.from({ length: 250 }, (_, i) => sendWebhook(app, `/orderXpaid/${i}`)));
  await expect(app.page.getByText('251 stored')).toBeVisible();

  const rows = requestRows(app.page);
  await app.page.getByLabel('Search requests').fill('ORDER_PAID');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('/order_paid');

  await sendWebhook(app, '/order_paid/again');
  await sendWebhook(app, '/something-else');
  await expect(rows).toHaveCount(2);

  await app.page.getByLabel('Method').selectOption('GET');
  await expect(app.page.getByText('No stored requests match')).toBeVisible();
  await app.page.getByRole('button', { name: 'Clear search' }).click();
  await expect(app.page.getByText('/something-else')).toBeVisible();
});

test('loads older requests on demand', async ({ app }) => {
  await sendWebhook(app, '/oldest');
  await Promise.all(Array.from({ length: 250 }, (_, i) => sendWebhook(app, `/newer/${i}`)));
  await expect(app.page.getByText('251 stored')).toBeVisible();
  await app.restart();

  const list = app.page.getByRole('listbox');
  await list.focus();
  await app.page.keyboard.press('End');
  await app.page.getByRole('button', { name: 'Load older requests' }).click();
  await list.focus();
  await app.page.keyboard.press('End');
  await expect(requestRows(app.page, { selected: true })).toContainText('/oldest');
  await expect(app.page.getByRole('button', { name: 'Load older requests' })).toHaveCount(0);
});

test('can be used from the keyboard', async ({ app }) => {
  await sendWebhook(app, '/first');
  await sendWebhook(app, '/second');
  await expect(app.page.getByText('2 stored')).toBeVisible();

  await app.page.getByRole('listbox').focus();
  await app.page.keyboard.press('ArrowDown');
  await expect(requestRows(app.page, { selected: true })).toContainText('/second');
  await app.page.keyboard.press('ArrowDown');
  await expect(requestRows(app.page, { selected: true })).toContainText('/first');
  await expect(app.page.getByRole('heading', { name: 'Request 1' })).toBeVisible();

  await app.page.keyboard.press('Escape');
  await expect(app.page.getByRole('heading', { name: 'Request 1' })).toHaveCount(0);
  await expect(app.page.getByRole('listbox')).toBeFocused();

  await app.page.keyboard.press('Control+f');
  await expect(app.page.getByLabel('Search requests')).toBeFocused();
});

test('replays a webhook with its original headers and body', async ({ app }) => {
  const endpoint = await createEndpoint();
  await endpoint.start();
  try {
    await sendWebhook(app);
    await replayFirstEvent(app.page, endpoint.url);

    const row = app.page.getByTestId('replay-1');
    await expect(row).toContainText('Delivered');
    await expect(row).toContainText('1 of 5');
    expect(endpoint.received).toHaveLength(1);
    expect(endpoint.received[0].body).toBe(BODY);
    expect(endpoint.received[0].headers['x-razorpay-signature']).toBe('test_sig');
  } finally {
    await endpoint.stop();
  }
});

test('keeps retrying through an outage and delivers once the endpoint is back', async ({ app }) => {
  const endpoint = await createEndpoint();
  try {
    await sendWebhook(app);
    await replayFirstEvent(app.page, endpoint.url);
    const row = app.page.getByTestId('replay-1');
    await expect(row).toContainText('Waiting to retry');
    await expect(row).toContainText('ECONNREFUSED');

    await endpoint.start();
    await expect(row).toContainText('Delivered', { timeout: 15_000 });
    expect(endpoint.received).toHaveLength(1);
  } finally {
    await endpoint.stop();
  }
});

test('finishes queued replays after the app is closed and reopened', async ({ app }) => {
  const endpoint = await createEndpoint();
  await endpoint.start();
  try {
    await sendWebhook(app);
    await app.page.getByRole('button', { name: /^Replays/ }).click();
    await app.page.getByRole('button', { name: 'Pause sending' }).click();
    await expect(app.page.getByRole('button', { name: 'Resume sending' })).toBeVisible();
    await replayFirstEvent(app.page, endpoint.url);
    await expect(app.page.getByTestId('replay-1')).toContainText('Queued');
    expect(endpoint.received).toHaveLength(0);

    await app.restart();

    await app.page.getByRole('button', { name: /^Replays/ }).click();
    await expect(app.page.getByTestId('replay-1')).toContainText('Delivered');
    expect(endpoint.received).toHaveLength(1);
  } finally {
    await endpoint.stop();
  }
});

test('explains what is wrong with a replay it cannot send', async ({ app }) => {
  await sendWebhook(app);
  await app.page.getByText('/webhook/razorpay').click();
  await app.page.getByLabel('Target URL').fill('ftp://example.com');
  await app.page.getByRole('button', { name: 'Replay', exact: true }).click();
  await expect(app.page.getByRole('status')).toHaveText(
    'Target URL must start with http:// or https://'
  );
});

test('does not let other websites read the event stream', async ({ app }) => {
  const connect = (origin: string): Promise<string> =>
    new Promise((resolve) => {
      const socket = new WebSocket(app.wsUrl, { origin });
      socket.once('open', () => {
        socket.terminate();
        resolve('open');
      });
      socket.once('error', () => resolve('refused'));
    });

  expect(await connect('https://example.com')).toBe('refused');
  expect(await connect('file://')).toBe('open');
});
