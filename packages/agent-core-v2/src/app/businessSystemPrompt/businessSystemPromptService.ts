import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

import {
  KIMI_CODE_PROVIDER_NAME,
  OAuthUnauthorizedError,
  resolveKimiCodeRuntimeAuth,
} from '@moonshot-ai/kimi-code-account';
import { dirname, join } from 'pathe';
import { z } from 'zod';

import { Disposable } from '#/_base/di/lifecycle';
import { Emitter, type Event } from '#/_base/event';
import { ILogService } from '#/_base/log/log';
import { IOAuthService } from '#/features/auth/auth';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import {
  CloudBrowserPolicySchema,
  type CloudBrowserPolicy,
} from '#/app/browserPolicy/browserPolicy';
import { IConfigService } from '#/app/config/config';
import { kimiRegionEnv } from '#/features/serviceRegion/service';
import { KIMI_REGION_PROFILES } from '#/features/serviceRegion/profile';
import { isOAuthCatalogVendor } from '#/features/providerCatalog/catalog/provider/provider-definition';
import type { OAuthRef } from '#/features/providerCatalog/catalog/provider/provider';
import { IProviderCatalogService } from '#/features/providerCatalog/catalog/providerCatalogService';

import {
  BUSINESS_SYSTEM_PROMPT_FETCH_TIMEOUT_MS,
  fetchBusinessSystemPrompt,
  IBusinessSystemPromptService,
  normalizeCloudBrowserPolicy,
  type BusinessSystemPromptFetchOutcome,
  type BusinessSystemPromptRefreshReason,
  type FetchBusinessSystemPromptOptions,
} from './businessSystemPrompt';

const ENABLED_HOST_PLATFORMS = new Set(['kimi_code_cli', 'kimi_code_desktop']);
const BROWSER_POLICY_CACHE_FILE = 'business-browser-policy.json';

const browserPolicyCacheSchema = z.object({
  version: z.literal(1),
  entries: z.record(z.string(), CloudBrowserPolicySchema),
});

interface RefreshResult {
  readonly outcome:
    | BusinessSystemPromptFetchOutcome
    | { readonly kind: 'skipped' };
  readonly identityKey?: string;
  readonly accessToken?: string;
}

interface InFlightRefresh {
  readonly controller: AbortController;
  promise: Promise<void>;
}

export class BusinessSystemPromptService
  extends Disposable
  implements IBusinessSystemPromptService
{
  declare readonly _serviceBrand: undefined;

  readonly startupReady: Promise<void>;
  private readonly _onDidChangeBrowserPolicy = this._register(new Emitter<void>());
  readonly onDidChangeBrowserPolicy: Event<void> = this._onDidChangeBrowserPolicy.event;

  private readonly enabled: boolean;
  private readonly browserPolicyCacheFile: string | undefined;
  private committedValue: string | undefined;
  private committedBrowserPolicy: CloudBrowserPolicy | undefined;
  private committedIdentityKey: string | undefined;
  private inFlight: InFlightRefresh | undefined;
  private generation = 0;
  private disposed = false;

  constructor(
    @IConfigService private readonly config: IConfigService,
    @IProviderCatalogService private readonly providers: IProviderCatalogService,
    @IOAuthService private readonly oauth: IOAuthService,
    @IBootstrapService private readonly bootstrap: IBootstrapService,
    @ILogService private readonly log: ILogService,
  ) {
    super();
    this.enabled = ENABLED_HOST_PLATFORMS.has(bootstrap.clientIdentity.platform);
    this.browserPolicyCacheFile =
      bootstrap.cacheDir === undefined
        ? undefined
        : join(bootstrap.cacheDir, BROWSER_POLICY_CACHE_FILE);
    this._register(
      oauth.onDidChangeIdentity((event) => {
        if (event.provider !== KIMI_CODE_PROVIDER_NAME) return;
        if (event.kind === 'logged_out') {
          this.clear();
        } else {
          this.refreshInBackground('identity-changed');
        }
      }),
    );
    this._register({
      dispose: () => {
        this.disposed = true;
        this.invalidate();
      },
    });
    this.startupReady = this.enabled ? this.beginRefresh('startup') : Promise.resolve();
  }

  browserPolicy(): CloudBrowserPolicy | undefined {
    if (!this.enabled || this.disposed) return undefined;
    this.reconcileConfiguredIdentity();
    return this.committedBrowserPolicy;
  }

  async captureForNewSession(): Promise<string | undefined> {
    await this.startupReady;
    if (!this.enabled || this.disposed) return undefined;
    this.reconcileConfiguredIdentity();
    const captured = this.committedValue;
    this.refreshInBackground('session-created');
    return captured;
  }

  refreshInBackground(reason: BusinessSystemPromptRefreshReason): void {
    if (!this.enabled || this.disposed) return;
    if (reason === 'identity-changed') {
      this.invalidate();
      this.committedValue = undefined;
      this.committedIdentityKey = undefined;
      this.setBrowserPolicy(undefined);
    } else if (this.inFlight !== undefined) {
      return;
    }
    void this.beginRefresh(reason);
  }

  clear(): void {
    this.invalidate();
    this.committedValue = undefined;
    this.committedIdentityKey = undefined;
    this.setBrowserPolicy(undefined);
  }

  protected fetchConfig(
    options: FetchBusinessSystemPromptOptions,
  ): Promise<BusinessSystemPromptFetchOutcome> {
    return fetchBusinessSystemPrompt(options);
  }

  private beginRefresh(reason: BusinessSystemPromptRefreshReason): Promise<void> {
    const generation = this.generation;
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(BUSINESS_SYSTEM_PROMPT_FETCH_TIMEOUT_MS),
    ]);
    const entry: InFlightRefresh = { controller, promise: Promise.resolve() };
    const promise = this.performRefresh(signal, generation)
      .then((result) => {
        if (this.disposed || generation !== this.generation) return;
        if (result.outcome.kind === 'skipped') return;
        if (result.outcome.kind === 'success') {
          if (
            result.identityKey === undefined ||
            this.configuredIdentityKey() !== result.identityKey
          ) {
            return;
          }
          this.committedValue = result.outcome.value;
          this.committedIdentityKey = result.identityKey;
          this.setBrowserPolicy(result.outcome.browser);
          if (result.accessToken !== undefined) {
            this.persistBrowserPolicy(result.identityKey, result.accessToken, result.outcome.browser);
          }
          return;
        }
        this.log.warn('business system prompt refresh failed', { reason, generation });
      })
      .catch(() => {
        if (!this.disposed && generation === this.generation) {
          this.log.warn('business system prompt refresh failed', { reason, generation });
        }
      })
      .finally(() => {
        if (this.inFlight === entry) this.inFlight = undefined;
      });
    entry.promise = promise;
    this.inFlight = entry;
    return promise;
  }

  private async performRefresh(signal: AbortSignal, generation: number): Promise<RefreshResult> {
    await Promise.all([this.config.ready, this.providers.ready]);
    if (this.disposed || generation !== this.generation || signal.aborted) {
      return { outcome: { kind: 'failure' } };
    }
    const auth = this.resolveManagedAuth();
    if (auth === undefined) return { outcome: { kind: 'skipped' } };
    const cachedTokenLookup = Promise.resolve(
      this.oauth.getCachedAccessToken(KIMI_CODE_PROVIDER_NAME, auth.oauthRef),
    )
      .then((token) => {
        if (!this.disposed && generation === this.generation && !signal.aborted) {
          this.hydrateBrowserPolicy(auth.identityKey, token);
        }
      })
      .catch(() => undefined);
    const tokenProvider = this.oauth.resolveTokenProvider(
      KIMI_CODE_PROVIDER_NAME,
      auth.oauthRef,
    );
    if (tokenProvider === undefined) {
      await cachedTokenLookup;
      return { outcome: { kind: 'skipped' }, identityKey: auth.identityKey };
    }
    let accessToken: string;
    try {
      accessToken = await raceWithSignal(tokenProvider.getAccessToken(), signal);
    } catch (error) {
      await cachedTokenLookup;
      if (error instanceof OAuthUnauthorizedError) {
        return { outcome: { kind: 'skipped' }, identityKey: auth.identityKey };
      }
      throw error;
    }
    if (signal.aborted) return { outcome: { kind: 'failure' }, identityKey: auth.identityKey };
    if (accessToken.trim().length === 0) {
      return { outcome: { kind: 'failure' }, identityKey: auth.identityKey };
    }
    const outcome = await this.fetchConfig({
      baseUrl: auth.baseUrl,
      accessToken,
      headers: this.bootstrap.args.requestHeaders,
      signal,
    });
    await cachedTokenLookup;
    return { outcome, identityKey: auth.identityKey, accessToken };
  }

  private reconcileConfiguredIdentity(): void {
    const identityKey = this.configuredIdentityKey();
    if (
      this.committedIdentityKey === undefined ||
      identityKey === this.committedIdentityKey
    ) {
      return;
    }
    this.invalidate();
    this.committedValue = undefined;
    this.committedIdentityKey = undefined;
    this.setBrowserPolicy(undefined);
  }

  private setBrowserPolicy(policy: CloudBrowserPolicy | undefined): void {
    const next = normalizeCloudBrowserPolicy(policy);
    if (JSON.stringify(next ?? null) === JSON.stringify(this.committedBrowserPolicy ?? null)) {
      return;
    }
    this.committedBrowserPolicy = next;
    this._onDidChangeBrowserPolicy.fire();
  }

  private hydrateBrowserPolicy(
    identityKey: string,
    accessToken: string | undefined,
  ): void {
    if (accessToken === undefined || accessToken.trim().length === 0 || this.browserPolicyCacheFile === undefined) {
      this.setBrowserPolicy(undefined);
      return;
    }
    let entries: Record<string, CloudBrowserPolicy>;
    try {
      const raw: unknown = JSON.parse(readFileSync(this.browserPolicyCacheFile, 'utf8'));
      entries = browserPolicyCacheSchema.parse(raw).entries;
    } catch {
      this.setBrowserPolicy(undefined);
      return;
    }
    this.setBrowserPolicy(entries[browserPolicyCacheKey(identityKey, accessToken)]);
  }

  private persistBrowserPolicy(
    identityKey: string,
    accessToken: string,
    policy: CloudBrowserPolicy | undefined,
  ): void {
    if (this.browserPolicyCacheFile === undefined) return;
    const file = this.browserPolicyCacheFile;
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      let entries: Record<string, CloudBrowserPolicy> = {};
      try {
        const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
        entries = browserPolicyCacheSchema.parse(raw).entries;
      } catch {}
      const key = browserPolicyCacheKey(identityKey, accessToken);
      const next = normalizeCloudBrowserPolicy(policy);
      if (next === undefined) {
        delete entries[key];
      } else {
        entries[key] = next;
      }
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(
        temp,
        JSON.stringify({ version: 1, entries } satisfies z.infer<typeof browserPolicyCacheSchema>),
        { mode: 0o600 },
      );
      renameSync(temp, file);
    } catch (error) {
      rmSync(temp, { force: true });
      this.log.warn('failed to persist business browser policy cache', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private configuredIdentityKey(): string | undefined {
    return this.resolveManagedAuth()?.identityKey;
  }

  private resolveManagedAuth(): {
    readonly baseUrl: string;
    readonly oauthRef: OAuthRef;
    readonly identityKey: string;
  } | undefined {
    const provider = this.providers.getProviderConfig(KIMI_CODE_PROVIDER_NAME);
    if (
      provider === undefined ||
      !isOAuthCatalogVendor(provider.type) ||
      provider.oauth === undefined
    ) {
      return undefined;
    }
    const runtime = resolveKimiCodeRuntimeAuth({
      configuredBaseUrl: provider.baseUrl,
      configuredOAuthRef: provider.oauth,
      env: kimiRegionEnv(this.bootstrap),
    });
    const baseUrl =
      runtime.baseUrl ?? KIMI_REGION_PROFILES[this.oauth.getRegion()].baseUrl;
    return {
      baseUrl,
      oauthRef: runtime.oauthRef,
      identityKey: JSON.stringify([
        baseUrl,
        runtime.oauthRef.storage,
        runtime.oauthRef.key,
        runtime.oauthRef.oauthHost,
      ]),
    };
  }

  private invalidate(): void {
    this.generation += 1;
    this.inFlight?.controller.abort();
    this.inFlight = undefined;
  }
}

function tokenIdentityClaim(accessToken: string): string {
  const parts = accessToken.split('.');
  if (parts.length === 3) {
    try {
      const payload: unknown = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
      if (typeof payload === 'object' && payload !== null && !Array.isArray(payload)) {
        const record = payload as Record<string, unknown>;
        const claims: Record<string, string | number> = {};
        for (const key of [
          'iss',
          'sub',
          'user_id',
          'workspace_id',
          'workspace_name',
          'business_id',
          'org_id',
          'tenant_id',
          'domain',
        ]) {
          const value = record[key];
          if (typeof value === 'string' || typeof value === 'number') claims[key] = value;
        }
        if (Object.keys(claims).length > 0) return `jwt:${JSON.stringify(claims)}`;
      }
    } catch {}
  }
  return `token:${accessToken}`;
}

function browserPolicyCacheKey(identityKey: string, accessToken: string): string {
  return createHash('sha256')
    .update(`${identityKey}\0${tokenIdentityClaim(accessToken)}`)
    .digest('hex');
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException('The operation was aborted.', 'AbortError');
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(abortReason(signal));
  }
  let onAbort = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(abortReason(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([promise, aborted]).finally(() => {
    signal.removeEventListener('abort', onAbort);
  });
}
