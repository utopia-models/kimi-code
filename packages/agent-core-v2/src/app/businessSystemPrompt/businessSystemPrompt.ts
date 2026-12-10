import { z } from 'zod';

import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import type { Event } from '#/_base/event';
import {
  CloudBrowserPolicySchema,
  type CloudBrowserPolicy,
} from '#/app/browserPolicy/browserPolicy';

export const BUSINESS_SYSTEM_PROMPT_CONFIG_NAME = 'business_system_prompt';
export const BUSINESS_SYSTEM_PROMPT_MAX_LENGTH = 3_000;
export const BUSINESS_SYSTEM_PROMPT_FETCH_TIMEOUT_MS = 5_000;

const businessSystemPromptResponseSchema = z.object({
  name: z.literal(BUSINESS_SYSTEM_PROMPT_CONFIG_NAME),
  config: z.object({
    enabled: z.boolean(),
    system_prompt: z.string().max(BUSINESS_SYSTEM_PROMPT_MAX_LENGTH),
    browser: CloudBrowserPolicySchema.optional(),
  }),
});

export type BusinessSystemPromptFetchOutcome =
  | {
      readonly kind: 'success';
      readonly value: string | undefined;
      readonly browser?: CloudBrowserPolicy;
    }
  | { readonly kind: 'failure' };

export type BusinessSystemPromptRefreshReason =
  | 'startup'
  | 'session-created'
  | 'identity-changed';

export interface FetchBusinessSystemPromptOptions {
  readonly baseUrl: string;
  readonly accessToken: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}

export interface IBusinessSystemPromptService {
  readonly _serviceBrand: undefined;
  readonly startupReady: Promise<void>;
  readonly onDidChangeBrowserPolicy: Event<void>;

  browserPolicy(): CloudBrowserPolicy | undefined;
  captureForNewSession(): Promise<string | undefined>;
  refreshInBackground(reason: BusinessSystemPromptRefreshReason): void;
  clear(): void;
}

export const IBusinessSystemPromptService: ServiceIdentifier<IBusinessSystemPromptService> =
  createDecorator<IBusinessSystemPromptService>('businessSystemPromptService');

export function normalizeCloudBrowserPolicy(
  policy: CloudBrowserPolicy | undefined,
): CloudBrowserPolicy | undefined {
  if (policy === undefined || policy.mode === undefined || policy.mode === 'enabled') {
    return undefined;
  }
  return policy;
}

export function parseBusinessSystemPromptResponse(value: unknown): BusinessSystemPromptFetchOutcome {
  const parsed = businessSystemPromptResponseSchema.safeParse(value);
  if (!parsed.success) return { kind: 'failure' };
  const browser = normalizeCloudBrowserPolicy(parsed.data.config.browser);
  if (!parsed.data.config.enabled) {
    return { kind: 'success', value: undefined, ...(browser === undefined ? {} : { browser }) };
  }
  const prompt = parsed.data.config.system_prompt.trim();
  return {
    kind: 'success',
    value: prompt.length === 0 ? undefined : prompt,
    ...(browser === undefined ? {} : { browser }),
  };
}

export async function fetchBusinessSystemPrompt(
  options: FetchBusinessSystemPromptOptions,
): Promise<BusinessSystemPromptFetchOutcome> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutSignal = AbortSignal.timeout(BUSINESS_SYSTEM_PROMPT_FETCH_TIMEOUT_MS);
  const signal = options.signal === undefined
    ? timeoutSignal
    : AbortSignal.any([options.signal, timeoutSignal]);
  try {
    const response = await fetchImpl(
      `${options.baseUrl.replace(/\/+$/, '')}/client_configs`,
      {
        method: 'POST',
        headers: {
          ...options.headers,
          accept: 'application/json',
          'content-type': 'application/json',
          authorization: `Bearer ${options.accessToken}`,
        },
        body: JSON.stringify({ name: BUSINESS_SYSTEM_PROMPT_CONFIG_NAME }),
        signal,
      },
    );
    if (!response.ok) return { kind: 'failure' };
    return parseBusinessSystemPromptResponse(await response.json());
  } catch {
    return { kind: 'failure' };
  }
}
