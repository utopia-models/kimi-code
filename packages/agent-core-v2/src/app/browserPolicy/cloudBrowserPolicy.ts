import { z } from 'zod';

import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import type { Event } from '#/_base/event';

import type { CloudBrowserPolicy } from './browserPolicy';

export const BUSINESS_BROWSER_SETTINGS_CONFIG_NAME = 'business_browser_settings';
export const CLOUD_BROWSER_POLICY_MIN_REFRESH_INTERVAL_MS = 60_000;

export const cloudBrowserPolicyConfigSchema = z
  .object({
    builtin_browser_enabled: z.boolean(),
  })
  .transform(({ builtin_browser_enabled }): CloudBrowserPolicy | undefined =>
    builtin_browser_enabled ? undefined : { mode: 'disabled' },
  );

export interface ICloudBrowserPolicyService {
  readonly _serviceBrand: undefined;
  readonly ready: Promise<void>;
  readonly onDidChange: Event<void>;

  browserPolicy(): CloudBrowserPolicy | undefined;
  refreshInBackground(): void;
}

export const ICloudBrowserPolicyService: ServiceIdentifier<ICloudBrowserPolicyService> =
  createDecorator<ICloudBrowserPolicyService>('cloudBrowserPolicyService');
