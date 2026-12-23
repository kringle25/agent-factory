/**
 * The tracker and forge clients of the providers the config names (`providers.ts`). Every place
 * that talks to the tracker or the target's forge builds its client here, so a provider the
 * config names is the one used everywhere, the dispatcher and its tools alike.
 */
import { Forge, type ForgeOptions } from "./forge";
import { GitHubForge } from "./github";
import { JiraTracker } from "./jira";
import {
  type CodeForge,
  FORGE_PROVIDERS,
  type ForgeProvider,
  providerOf,
  type TicketTracker,
  type TrackerProvider,
} from "./providers";
import { Tracker, type TrackerOptions } from "./tracker";

/** The tracker client of the provider the config names. */
export function trackerOf(
  provider: TrackerProvider,
  o: TrackerOptions & { email?: string },
): TicketTracker {
  switch (provider) {
    case "linear":
      return new Tracker(o);
    case "jira": {
      // parseLoopConfig lets a Jira tracker through only with all three; this says so to tsc.
      if (!("apiKey" in o) || !o.api || !o.email)
        throw new Error("a Jira tracker needs its site (api), email and token (key_file)");
      return new JiraTracker({ site: o.api, email: o.email, token: o.apiKey, project: o.team });
    }
    default: {
      // Only a name providerOf let through gets here, and each has a case above.
      const none: never = provider;
      throw new Error(`there is no tracker client for ${String(none)}`);
    }
  }
}

/** The forge client of the provider the config names. */
export function forgeOf(provider: ForgeProvider, o: ForgeOptions): CodeForge {
  switch (provider) {
    case "forgejo":
      return new Forge(o);
    case "github":
      return new GitHubForge(o);
    default: {
      const none: never = provider;
      throw new Error(`there is no forge client for ${String(none)}`);
    }
  }
}

/** The keys of config/factory.yaml that are about the forge. */
const FORGE_KEYS = ["forge_api", "forge_provider"];

/**
 * Which forge `forge_api` is, from config/factory.yaml. A key that begins like these and is
 * neither is refused, so a misspelled `forge_provider` is not taken for one left out.
 */
export function forgeProviderOf(config: Record<string, unknown>): ForgeProvider {
  const odd = Object.keys(config).find((k) => /^forge/.test(k) && !FORGE_KEYS.includes(k));
  if (odd)
    throw new Error(
      `${odd} is not a key of factory.yaml: the forge's are ${FORGE_KEYS.join(", ")}`,
    );
  return providerOf(config.forge_provider, FORGE_PROVIDERS, "forge_provider");
}
