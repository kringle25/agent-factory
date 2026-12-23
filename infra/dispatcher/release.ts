/** What a deployment has to know of a commit, whoever starts it (deploy.ts, deploy-self.ts). */
import type { $ } from "bun";

export const RELEASES = "/opt/agent-factory-releases";

/** The host's facts and its Bun, as the commit has them and not this checkout. */
export async function hostOf(sh: InstanceType<typeof $.Shell>, commit: string) {
  const factory = Bun.YAML.parse(await sh`git show ${commit}:config/factory.yaml`.text()) as {
    dispatcher: { node: string; ctid: number; hostname: string };
  };
  const { packageManager } = (await sh`git show ${commit}:package.json`.json()) as {
    packageManager: string;
  };
  return { host: factory.dispatcher, bun: packageManager.replace(/^bun@/, "") };
}

/** A name that sorts by the time it was deployed. */
export const nameOf = (commit: string): string =>
  `${Math.floor(Date.now() / 1000)}-${commit.slice(0, 12)}`;
