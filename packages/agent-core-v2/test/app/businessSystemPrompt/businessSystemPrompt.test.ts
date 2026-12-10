import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'pathe';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { KIMI_CODE_PROVIDER_NAME, OAuthUnauthorizedError } from '@moonshot-ai/kimi-code-account';
import { createKimiServices, serviceError, type KimiServices } from '@moonshot-ai/testkit/services';

import { DisposableStore } from '#/_base/di/lifecycle';
import { createServices, type TestInstantiationService } from '#/_base/di/test';
import { Emitter } from '#/_base/event';
import { ILogService } from '#/_base/log/log';
import { IOAuthService, type OAuthIdentityChange } from '#/features/auth/auth';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import {
  BUSINESS_SYSTEM_PROMPT_CONFIG_NAME,
  fetchBusinessSystemPrompt,
  parseBusinessSystemPromptResponse,
} from '#/app/businessSystemPrompt/businessSystemPrompt';
import { BusinessSystemPromptService } from '#/app/businessSystemPrompt/businessSystemPromptService';
import { IConfigService } from '#/app/config/config';
import type { ProviderConfig } from '#/features/providerCatalog/catalog/provider/provider';
import { IProviderCatalogService } from '#/features/providerCatalog/catalog/providerCatalogService';

const BASE_URL = 'https://coding.example.test/coding/v1';
const OAUTH_HOST = 'https://oauth.example.test';

function promptConfig(prompt: string, enabled = true, browser?: unknown) {
  return {
    enabled,
    system_prompt: prompt,
    ...(browser === undefined ? {} : { browser }),
  };
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('business system prompt response', () => {
  it('normalizes a valid prompt', () => {
    expect(parseBusinessSystemPromptResponse({
      name: BUSINESS_SYSTEM_PROMPT_CONFIG_NAME,
      config: { enabled: true, system_prompt: '  organization rule  ' },
    })).toEqual({ kind: 'success', value: 'organization rule' });
  });

  it.each([
    { enabled: false, system_prompt: 'disabled' },
    { enabled: true, system_prompt: ' \n\t ' },
  ])('treats disabled or blank config as a successful empty value', (config) => {
    expect(parseBusinessSystemPromptResponse({
      name: BUSINESS_SYSTEM_PROMPT_CONFIG_NAME,
      config,
    })).toEqual({ kind: 'success', value: undefined });
  });

  it.each([
    null,
    {},
    { name: 'other', config: { enabled: true, system_prompt: 'rule' } },
    { name: BUSINESS_SYSTEM_PROMPT_CONFIG_NAME, config: { enabled: 'yes', system_prompt: 'rule' } },
    { name: BUSINESS_SYSTEM_PROMPT_CONFIG_NAME, config: { enabled: true, system_prompt: 1 } },
    { name: BUSINESS_SYSTEM_PROMPT_CONFIG_NAME, config: { enabled: true, system_prompt: 'x'.repeat(3_001) } },
  ])('rejects malformed response %#', (value) => {
    expect(parseBusinessSystemPromptResponse(value)).toEqual({ kind: 'failure' });
  });

  it('parses the reserved browser policy even when the prompt is disabled', () => {
    expect(parseBusinessSystemPromptResponse({
      name: BUSINESS_SYSTEM_PROMPT_CONFIG_NAME,
      config: {
        enabled: false,
        system_prompt: '',
        browser: { mode: 'disabled', reason: 'DLP policy' },
      },
    })).toEqual({
      kind: 'success',
      value: undefined,
      browser: { mode: 'disabled', reason: 'DLP policy' },
    });
  });

  it.each([undefined, { mode: 'enabled' }, {}])(
    'omits non-restrictive browser policies (%j)',
    (browser) => {
      expect(parseBusinessSystemPromptResponse({
        name: BUSINESS_SYSTEM_PROMPT_CONFIG_NAME,
        config: { enabled: true, system_prompt: 'rule', browser },
      })).toEqual({ kind: 'success', value: 'rule' });
    },
  );

  it('rejects an invalid reserved browser mode', () => {
    expect(parseBusinessSystemPromptResponse({
      name: BUSINESS_SYSTEM_PROMPT_CONFIG_NAME,
      config: { enabled: true, system_prompt: 'rule', browser: { mode: 'unknown' } },
    })).toEqual({ kind: 'failure' });
  });

  it('posts OAuth identity and the exact config name', async () => {
    const services = createKimiServices({ accessToken: 'access-token' });
    services.clientConfig(BUSINESS_SYSTEM_PROMPT_CONFIG_NAME, promptConfig('rule'));

    await expect(fetchBusinessSystemPrompt({
      baseUrl: `${services.baseUrl}/`,
      accessToken: 'access-token',
      headers: { 'x-host': 'test' },
      fetchImpl: services.fetch,
    })).resolves.toEqual({ kind: 'success', value: 'rule' });

    const requests = services.requests('client-configs');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: 'POST',
      authorization: 'Bearer access-token',
      json: { name: BUSINESS_SYSTEM_PROMPT_CONFIG_NAME },
      headers: expect.objectContaining({
        'content-type': 'application/json',
        'x-host': 'test',
      }),
    });
    services.verify();
    await services.close();
  });

  it('fails after the five second timeout', async () => {
    vi.useFakeTimers();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms);
      return controller.signal;
    });
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation((_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }),
    );
    try {
      const pending = fetchBusinessSystemPrompt({
        baseUrl: BASE_URL,
        accessToken: 'token',
        fetchImpl,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(pending).resolves.toEqual({ kind: 'failure' });
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  it('distinguishes transport and HTTP failures from an empty config', async () => {
    const services = createKimiServices({ accessToken: 'token' });
    services.clientConfig(BUSINESS_SYSTEM_PROMPT_CONFIG_NAME, serviceError(503));
    await expect(fetchBusinessSystemPrompt({
      baseUrl: services.baseUrl,
      accessToken: 'token',
      fetchImpl: services.fetch,
    })).resolves.toEqual({ kind: 'failure' });
    await services.close();

    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error('offline'));
    await expect(fetchBusinessSystemPrompt({
      baseUrl: BASE_URL,
      accessToken: 'token',
      fetchImpl,
    })).resolves.toEqual({ kind: 'failure' });
  });
});

describe('BusinessSystemPromptService', () => {
  let services: KimiServices;
  let disposables: DisposableStore;
  let ix: TestInstantiationService;
  let identityEvents: Emitter<OAuthIdentityChange>;
  let provider: ProviderConfig | undefined;
  let getAccessToken: ReturnType<typeof vi.fn<() => Promise<string>>>;
  let warn: ReturnType<typeof vi.fn<(message: string, payload?: unknown) => void>>;
  let cacheDir: string;
  let cachedToken: string | undefined;

  beforeEach(() => {
    services = createKimiServices();
    vi.stubGlobal('fetch', services.fetch);
    disposables = new DisposableStore();
    cacheDir = mkdtempSync(join(tmpdir(), 'kimi-business-browser-cache-'));
    cachedToken = 'access-token';
    identityEvents = disposables.add(new Emitter<OAuthIdentityChange>());
    getAccessToken = vi.fn(async () => 'access-token');
    provider = {
      type: 'kimi',
      baseUrl: services.baseUrl,
      oauth: { storage: 'file', key: 'business-prompt-test', oauthHost: OAUTH_HOST },
    };
    warn = vi.fn<(message: string, payload?: unknown) => void>();
    ix = createServices(disposables, {
      additionalServices: (reg) => {
        reg.definePartialInstance(IConfigService, { ready: Promise.resolve() });
        reg.definePartialInstance(IProviderCatalogService, {
          ready: Promise.resolve(),
          getProviderConfig: (name) => name === KIMI_CODE_PROVIDER_NAME ? provider : undefined,
        });
        reg.definePartialInstance(IOAuthService, {
          onDidChangeIdentity: identityEvents.event,
          resolveTokenProvider: () => ({ getAccessToken }),
          getCachedAccessToken: async () => cachedToken,
          getRegion: () => 'global',
        });
        reg.definePartialInstance(IBootstrapService, {
          clientIdentity: {
            productName: 'kimi-code-cli',
            version: 'test',
            platform: 'kimi_code_cli',
          },
          args: { requestHeaders: { 'x-host': 'test' } },
          cacheDir,
          getEnv: () => undefined,
        });
        reg.definePartialInstance(ILogService, { warn });
      },
    });
  });

  afterEach(async () => {
    disposables.dispose();
    vi.unstubAllGlobals();
    await services.close();
    rmSync(cacheDir, { recursive: true, force: true });
  });

  function createService(): BusinessSystemPromptService {
    return disposables.add(ix.createInstance(BusinessSystemPromptService));
  }

  function reply(prompt: string, enabled = true, browser?: unknown): void {
    services.clientConfig(BUSINESS_SYSTEM_PROMPT_CONFIG_NAME, promptConfig(prompt, enabled, browser));
  }

  function failReply(status = 503): void {
    services.clientConfig(BUSINESS_SYSTEM_PROMPT_CONFIG_NAME, serviceError(status));
  }

  function requestCount(): number {
    return services.requests('client-configs').length;
  }

  it('waits for startup only, captures before refresh, and applies V2 to the next session', async () => {
    reply('V1');
    const startup = services.holdNext('client-configs');
    const service = createService();
    let captureSettled = false;
    const firstCapture = service.captureForNewSession().then((value) => {
      captureSettled = true;
      return value;
    });

    await startup.reached();
    expect(captureSettled).toBe(false);
    reply('V2');
    const background = services.holdNext('client-configs');
    startup.release();
    await expect(firstCapture).resolves.toBe('V1');
    await background.reached();

    background.release();
    await vi.waitFor(async () => {
      await expect(service.captureForNewSession()).resolves.toBe('V2');
    });
  });

  it('shares one background refresh across concurrent session captures', async () => {
    reply('V1');
    const service = createService();
    await service.startupReady;
    reply('V2');
    const background = services.holdNext('client-configs');

    await expect(Promise.all([
      service.captureForNewSession(),
      service.captureForNewSession(),
    ])).resolves.toEqual(['V1', 'V1']);
    await background.reached();
    expect(requestCount()).toBe(2);

    background.release();
    await vi.waitFor(async () => {
      await expect(service.captureForNewSession()).resolves.toBe('V2');
    });
  });

  it('settles startupReady with an empty value after startup failure', async () => {
    failReply();
    const service = createService();

    await expect(service.startupReady).resolves.toBeUndefined();
    await expect(service.captureForNewSession()).resolves.toBeUndefined();
  });

  it('bounds a hanging token lookup by the five second refresh timeout', async () => {
    vi.useFakeTimers();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms);
      return controller.signal;
    });
    try {
      getAccessToken.mockReturnValue(new Promise<string>(() => {}));
      const service = createService();
      let settled = false;
      const capture = service.captureForNewSession().then((value) => {
        settled = true;
        return value;
      });

      await vi.advanceTimersByTimeAsync(4_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(capture).resolves.toBeUndefined();
      expect(requestCount()).toBe(0);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  it('stops waiting for a hanging token lookup when identity changes', async () => {
    const hanging = deferred<string>();
    getAccessToken.mockReturnValueOnce(hanging.promise);
    const service = createService();
    let startupSettled = false;
    void service.startupReady.then(() => {
      startupSettled = true;
    });
    await vi.waitFor(() => expect(getAccessToken).toHaveBeenCalledTimes(1));
    expect(startupSettled).toBe(false);

    identityEvents.fire({ provider: KIMI_CODE_PROVIDER_NAME, kind: 'logged_out' });

    await expect(service.startupReady).resolves.toBeUndefined();
    expect(startupSettled).toBe(true);
    expect(requestCount()).toBe(0);
  });

  it('keeps the committed value when a background refresh fails', async () => {
    reply('V1');
    const service = createService();
    await service.startupReady;
    failReply();

    await expect(service.captureForNewSession()).resolves.toBe('V1');
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
    await expect(service.captureForNewSession()).resolves.toBe('V1');
  });

  it('commits a successful empty background config for the next session', async () => {
    reply('V1');
    const service = createService();
    await service.startupReady;
    reply('', true);

    await expect(service.captureForNewSession()).resolves.toBe('V1');
    await vi.waitFor(async () => {
      await expect(service.captureForNewSession()).resolves.toBeUndefined();
    });
  });

  it('invalidates an old response when identity changes', async () => {
    reply('old identity');
    const service = createService();
    await service.startupReady;
    const stale = services.holdNext('client-configs');
    await expect(service.captureForNewSession()).resolves.toBe('old identity');
    await stale.reached();
    expect(requestCount()).toBe(2);

    reply('new identity');
    identityEvents.fire({ provider: KIMI_CODE_PROVIDER_NAME, kind: 'authenticated' });
    await vi.waitFor(() => expect(requestCount()).toBe(3));
    stale.release();

    await vi.waitFor(async () => {
      await expect(service.captureForNewSession()).resolves.toBe('new identity');
    });
  });

  it('clears immediately on logout', async () => {
    reply('V1');
    const service = createService();
    await service.startupReady;

    identityEvents.fire({ provider: KIMI_CODE_PROVIDER_NAME, kind: 'logged_out' });

    await expect(service.captureForNewSession()).resolves.toBeUndefined();
  });

  it('does not fetch or warn without a managed OAuth provider', async () => {
    provider = undefined;
    const service = createService();

    await service.startupReady;
    await expect(service.captureForNewSession()).resolves.toBeUndefined();
    expect(requestCount()).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not warn when logged out or re-login is required, but warns on real failures', async () => {
    getAccessToken.mockRejectedValue(
      new OAuthUnauthorizedError('No token for "managed:kimi-code". Run /login to authenticate.'),
    );
    const loggedOut = createService();
    await loggedOut.startupReady;
    await expect(loggedOut.captureForNewSession()).resolves.toBeUndefined();
    expect(requestCount()).toBe(0);
    expect(warn).not.toHaveBeenCalled();
    loggedOut.dispose();

    getAccessToken.mockRejectedValue(new Error('oauth endpoint unreachable'));
    const failing = createService();
    await failing.startupReady;
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('enables the startup request for the desktop host', async () => {
    const desktop = {
      _serviceBrand: undefined,
      clientIdentity: {
        productName: 'kimi-code-desktop',
        version: 'test',
        platform: 'kimi_code_desktop',
      },
      args: { requestHeaders: {} },
      getEnv: () => undefined,
    } as unknown as IBootstrapService;
    ix.stub(IBootstrapService, desktop);
    reply('V1');
    const service = createService();

    await service.startupReady;

    expect(requestCount()).toBe(1);
  });

  it('persists a restrictive cloud browser policy across restarts and offline refreshes', async () => {
    reply('rule', true, { mode: 'disabled', reason: 'org-lock' });
    const first = createService();
    await first.startupReady;
    expect(first.browserPolicy()).toEqual({ mode: 'disabled', reason: 'org-lock' });
    first.dispose();

    failReply();
    const restarted = createService();
    expect(restarted.browserPolicy()).toBeUndefined();
    await restarted.startupReady;
    expect(restarted.browserPolicy()).toEqual({ mode: 'disabled', reason: 'org-lock' });
    await expect(restarted.captureForNewSession()).resolves.toBeUndefined();
    expect(restarted.browserPolicy()).toEqual({ mode: 'disabled', reason: 'org-lock' });
  });

  it('clears a cached restriction when the cloud relaxes it, and isolates workspace tokens', async () => {
    reply('rule', true, { mode: 'agent_only' });
    const service = createService();
    await service.startupReady;
    expect(service.browserPolicy()).toEqual({ mode: 'agent_only' });

    let eventCount = 0;
    service.onDidChangeBrowserPolicy(() => { eventCount += 1; });

    failReply();
    cachedToken = 'personal-workspace-token';
    identityEvents.fire({ provider: KIMI_CODE_PROVIDER_NAME, kind: 'authenticated' });
    expect(service.browserPolicy()).toBeUndefined();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
    expect(service.browserPolicy()).toBeUndefined();
    expect(eventCount).toBeGreaterThan(0);

    reply('rule');
    const relaxed = services.holdNext('client-configs');
    cachedToken = 'access-token';
    identityEvents.fire({ provider: KIMI_CODE_PROVIDER_NAME, kind: 'authenticated' });
    expect(service.browserPolicy()).toBeUndefined();
    await relaxed.reached();
    await vi.waitFor(() => expect(service.browserPolicy()).toEqual({ mode: 'agent_only' }));
    relaxed.release();
    await vi.waitFor(() => expect(service.browserPolicy()).toBeUndefined());
  });

  it('binds cached restrictions to JWT workspace claims across token refreshes', async () => {
    const jwt = (claims: Record<string, unknown>): string =>
      `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
    cachedToken = jwt({ sub: 'u1', business_id: 'biz-1', exp: 1 });
    getAccessToken.mockImplementation(async () => cachedToken!);
    reply('rule', true, { mode: 'disabled' });
    const service = createService();
    await service.startupReady;
    expect(service.browserPolicy()).toEqual({ mode: 'disabled' });
    service.dispose();

    cachedToken = jwt({ sub: 'u1', exp: 2 });
    failReply();
    const personal = createService();
    await personal.startupReady;
    expect(personal.browserPolicy()).toBeUndefined();
    personal.dispose();

    cachedToken = jwt({ sub: 'u1', business_id: 'biz-1', exp: 999 });
    const refreshed = createService();
    await refreshed.startupReady;
    expect(refreshed.browserPolicy()).toEqual({ mode: 'disabled' });
  });

  it('clears the cloud browser policy on logout without deleting the identity cache', async () => {
    reply('rule', true, { mode: 'disabled' });
    const service = createService();
    await service.startupReady;
    expect(service.browserPolicy()).toEqual({ mode: 'disabled' });

    failReply();
    cachedToken = undefined;
    identityEvents.fire({ provider: KIMI_CODE_PROVIDER_NAME, kind: 'logged_out' });
    expect(service.browserPolicy()).toBeUndefined();

    service.dispose();
    cachedToken = 'access-token';
    const offline = createService();
    await offline.startupReady;
    expect(offline.browserPolicy()).toEqual({ mode: 'disabled' });
  });

  it('does not enable managed requests for unrelated hosts', async () => {
    const unrelated = {
      _serviceBrand: undefined,
      clientIdentity: {
        productName: 'other-host',
        version: 'test',
        platform: 'other_platform',
      },
      args: { requestHeaders: {} },
      getEnv: () => undefined,
    } as unknown as IBootstrapService;
    ix.stub(IBootstrapService, unrelated);
    const service = createService();

    await service.startupReady;
    await expect(service.captureForNewSession()).resolves.toBeUndefined();
    expect(requestCount()).toBe(0);
  });
});
