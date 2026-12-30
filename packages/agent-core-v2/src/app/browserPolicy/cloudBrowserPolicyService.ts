import { Disposable } from '#/_base/di/lifecycle';
import type { Event } from '#/_base/event';
import {
  IKimiCodeClientConfigService,
  type KimiCodeClientConfig,
} from '#/app/kimiCodeClientConfig/kimiCodeClientConfig';

import type { CloudBrowserPolicy } from './browserPolicy';
import {
  BUSINESS_BROWSER_SETTINGS_CONFIG_NAME,
  CLOUD_BROWSER_POLICY_MIN_REFRESH_INTERVAL_MS,
  cloudBrowserPolicyConfigSchema,
  ICloudBrowserPolicyService,
} from './cloudBrowserPolicy';

export class CloudBrowserPolicyService extends Disposable implements ICloudBrowserPolicyService {
  declare readonly _serviceBrand: undefined;

  readonly ready: Promise<void>;
  readonly onDidChange: Event<void>;
  private readonly policy: KimiCodeClientConfig<CloudBrowserPolicy | undefined>;

  constructor(@IKimiCodeClientConfigService clientConfigs: IKimiCodeClientConfigService) {
    super();
    this.policy = this._register(
      clientConfigs.track({
        name: BUSINESS_BROWSER_SETTINGS_CONFIG_NAME,
        schema: cloudBrowserPolicyConfigSchema,
        workspace: 'business',
        minRefreshIntervalMs: CLOUD_BROWSER_POLICY_MIN_REFRESH_INTERVAL_MS,
      }),
    );
    this.ready = this.policy.ready;
    this.onDidChange = this.policy.onDidChange;
  }

  browserPolicy(): CloudBrowserPolicy | undefined {
    return this.policy.peek()?.config;
  }

  refreshInBackground(): void {
    this.policy.refreshInBackground();
  }
}
