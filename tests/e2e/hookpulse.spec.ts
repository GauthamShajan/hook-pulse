import { expect, type Page } from '@playwright/test';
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

async function replayFirstEvent(page: Page, targetUrl: string): Promise<void> {
  await page.getByText('/webhook/razorpay').first().click();
  await page.getByLabel('Target URL').fill(targetUrl);
  await page.getByRole('button', { name: 'Send replay' }).click();
  await expect(page.getByRole('status')).toHaveText('Queued as replay #1');
}

test('shows a captured webhook and its full payload', async ({ app }) => {
  await sendWebhook(app);
  await app.page.getByText('/webhook/razorpay').click();

  await expect(app.page.getByText('Event #1')).toBeVisible();
  await expect(app.page.getByText('"amount": 49900')).toBeVisible();
  await expect(app.page.getByText('"x-razorpay-signature": "test_sig"').first()).toBeVisible();
});

test('pauses the live log while the user scrolls, then catches up', async ({ app }) => {
  await Promise.all(Array.from({ length: 80 }, (_, i) => sendWebhook(app, `/first/${i}`)));
  await expect(app.page.getByText('Stored: 80')).toBeVisible();

  await app.page.getByText('/first/').first().hover();
  await app.page.mouse.wheel(0, 600);
  await expect(app.page.getByRole('button', { name: 'Paused — Resume' })).toBeVisible();

  await sendWebhook(app, '/while-paused');
  const resume = app.page.getByRole('button', { name: '1 new — Resume' });
  await expect(resume).toBeVisible();
  await expect(app.page.getByText('/while-paused')).toHaveCount(0);

  await resume.click();
  await expect(app.page.getByText('/while-paused')).toBeVisible();
});

test('replays a webhook with its original headers and body', async ({ app }) => {
  const endpoint = await createEndpoint();
  await endpoint.start();
  try {
    await sendWebhook(app);
    await replayFirstEvent(app.page, endpoint.url);

    const row = app.page.getByTestId('replay-1');
    await expect(row).toContainText('Delivered');
    await expect(row).toContainText('1/5');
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
    await expect(app.page.getByTestId('replay-1')).toContainText('Pending');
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
  await app.page.getByRole('button', { name: 'Send replay' }).click();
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
