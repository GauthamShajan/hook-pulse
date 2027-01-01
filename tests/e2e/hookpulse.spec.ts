import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
  const loadOlder = app.page.getByRole('button', { name: 'Load older requests' });
  await loadOlder.click();
  // The button goes away once the last page is in the list; before that, End stops at a newer row
  await expect(loadOlder).toHaveCount(0);
  await list.focus();
  await app.page.keyboard.press('End');
  await expect(requestRows(app.page, { selected: true })).toContainText('/oldest');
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

test('deletes all saved data, on screen and on disk', async ({ app }) => {
  const filesWithBody = (): string[] =>
    ['hookpulse.db', 'hookpulse.db-wal'].filter((name) =>
      fs.readFileSync(path.join(app.userData, name)).includes('payment.captured')
    );
  const endpoint = await createEndpoint();
  try {
    await sendWebhook(app);
    await replayFirstEvent(app.page, endpoint.url);
    await expect(app.page.getByTestId('replay-1')).toContainText('Waiting to retry');
    expect(filesWithBody()).not.toEqual([]);

    const open = app.page.getByRole('button', { name: 'Delete all', exact: true });
    const dialog = app.page.getByRole('dialog', { name: 'Delete all saved data?' });
    await open.click();
    await expect(dialog).toContainText('It cannot be undone');
    await expect(dialog).toContainText('Replays still waiting to be sent are deleted too');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await app.page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(open).toBeFocused();
    await expect(app.page.getByText('1 stored')).toBeVisible();

    await open.click();
    await dialog.getByRole('button', { name: 'Delete everything' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(app.page.getByText('0 stored')).toBeVisible();
    await expect(app.page.getByRole('heading', { name: 'No requests yet' })).toBeVisible();
    await expect(app.page.getByRole('heading', { name: 'Request 1' })).toHaveCount(0);
    await expect(app.page.getByText('No replays yet')).toBeVisible();
    expect(filesWithBody()).toEqual([]);

    // The deleted replay was due within a second of its first try
    await endpoint.start();
    await app.page.waitForTimeout(2_500);
    expect(endpoint.received).toHaveLength(0);

    await sendWebhook(app, '/after-deleting');
    await expect(requestRows(app.page)).toHaveCount(1);
    await app.restart();
    await expect(requestRows(app.page)).toHaveCount(1);
    await expect(requestRows(app.page)).toContainText('/after-deleting');
  } finally {
    await endpoint.stop();
  }
});

test('deletes one replay, then all replays, and keeps the requests', async ({ app }) => {
  const endpoint = await createEndpoint();
  try {
    await sendWebhook(app);
    await replayFirstEvent(app.page, endpoint.url);
    const replayButton = app.page.getByRole('button', { name: 'Replay', exact: true });
    for (const id of [2, 3]) {
      await replayButton.click();
      await expect(app.page.getByTestId(`replay-${id}`)).toContainText('Waiting to retry');
    }

    await app.page.getByRole('button', { name: 'Delete replay 2' }).click();
    await expect(app.page.getByTestId('replay-2')).toHaveCount(0);
    await expect(app.page.getByTestId('replay-1')).toBeVisible();
    await expect(app.page.getByTestId('replay-3')).toBeVisible();

    await app.page.getByRole('button', { name: 'Delete all replays' }).click();
    const dialog = app.page.getByRole('dialog', { name: 'Delete all replays?' });
    await expect(dialog).toContainText('It cannot be undone');
    await expect(dialog).toContainText('Your saved requests are kept');
    await dialog.getByRole('button', { name: 'Delete replays' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(app.page.getByText('No replays yet')).toBeVisible();
    await expect(app.page.getByRole('button', { name: 'Delete all replays' })).toBeDisabled();
    await expect(app.page.getByText('1 stored')).toBeVisible();

    await endpoint.start();
    await app.page.waitForTimeout(2_500);
    expect(endpoint.received).toHaveLength(0);

    // A new replay still works and does not reuse a number
    await replayButton.click();
    await expect(app.page.getByTestId('replay-4')).toContainText('Delivered');
    expect(endpoint.received).toHaveLength(1);
  } finally {
    await endpoint.stop();
  }
});

test('finishes cleaning the file if the app was closed during a deletion', async ({ app }) => {
  const db = path.join(app.userData, 'hookpulse.db');
  await sendWebhook(app);
  await expect(app.page.getByText('1 stored')).toBeVisible();
  await app.restart({
    whileClosed: () => {
      const sqlite = new DatabaseSync(db);
      sqlite.exec('DELETE FROM event_payloads; DELETE FROM captured_events;');
      sqlite.close();
      expect(fs.readFileSync(db).includes('payment.captured')).toBe(true);
    },
  });
  expect(fs.readFileSync(db).includes('payment.captured')).toBe(false);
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
