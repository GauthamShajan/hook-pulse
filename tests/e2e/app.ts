import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { _electron, test as base, type ElectronApplication, type Page } from '@playwright/test';

const PROJECT_ROOT = path.resolve(__dirname, '../..');
/** Set this to an installed or unpacked HookPulse executable to test that instead of `out/` */
const PACKAGED_APP = process.env['HOOKPULSE_EXECUTABLE'];

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

export interface HookPulseApp {
  electron: ElectronApplication;
  page: Page;
  sinkUrl: string;
  wsUrl: string;
  /** Folder that holds the throwaway database */
  userData: string;
  /** Closes the app and opens it again on the same database. */
  restart: (options?: { whileClosed?: () => void }) => Promise<void>;
}

/**
 * Runs the built app with its own ports and a throwaway database, so tests never touch the data of
 * a copy the developer has open.
 */
export const test = base.extend<{ app: HookPulseApp }>({
  // eslint-disable-next-line no-empty-pattern -- Playwright requires a destructured first argument
  app: async ({}, provide) => {
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'hookpulse-test-'));
    const proxyPort = await getFreePort();
    const wsPort = await getFreePort();

    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && key !== 'ELECTRON_RUN_AS_NODE') env[key] = value;
    }
    Object.assign(env, {
      HOOKPULSE_USER_DATA: userData,
      HOOKPULSE_PROXY_PORT: String(proxyPort),
      HOOKPULSE_WS_PORT: String(wsPort),
    });

    const launch = async (): Promise<{ electron: ElectronApplication; page: Page }> => {
      const args = PACKAGED_APP ? [] : ['.'];
      // Chromium's sandbox needs system setup that CI containers do not have
      if (process.env['CI'] && process.platform === 'linux') args.push('--no-sandbox');
      const electron = await _electron.launch({
        args,
        env,
        // A packaged app must find its own files, so do not start it inside the project
        ...(PACKAGED_APP
          ? { executablePath: PACKAGED_APP, cwd: path.dirname(PACKAGED_APP) }
          : { cwd: PROJECT_ROOT }),
      });
      const page = await electron.firstWindow();
      await page.getByText('Listening on').waitFor();
      return { electron, page };
    };

    const app: HookPulseApp = {
      ...(await launch()),
      sinkUrl: `http://127.0.0.1:${proxyPort}`,
      wsUrl: `ws://127.0.0.1:${wsPort}`,
      userData,
      restart: async ({ whileClosed } = {}) => {
        await app.electron.close();
        whileClosed?.();
        Object.assign(app, await launch());
      },
    };

    await provide(app);
    await app.electron.close();
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  },
});

export interface Endpoint {
  url: string;
  received: Array<{ headers: http.IncomingHttpHeaders; body: string }>;
  start: () => Promise<void>;
  stop: () => Promise<void>;
}

/** An endpoint that can be switched off and on again at the same address. */
export async function createEndpoint(): Promise<Endpoint> {
  const port = await getFreePort();
  const received: Endpoint['received'] = [];
  let server: http.Server | null = null;

  return {
    url: `http://127.0.0.1:${port}/hook`,
    received,
    start: async () => {
      server = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
        res.end('ok');
      });
      await new Promise<void>((resolve) => server?.listen(port, '127.0.0.1', resolve));
    },
    stop: async () => {
      server?.closeAllConnections();
      await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
      server = null;
    },
  };
}
