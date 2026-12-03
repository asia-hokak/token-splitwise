import { realpathSync } from "node:fs";
import { join, sep } from "node:path";

const SCOPE = "@token-splitwise/";

export type Escape = { name: string; from: string; resolved: string };

async function scopedDeps(dir: string): Promise<string[]> {
  const pkg = await Bun.file(join(dir, "package.json")).json();
  return Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter((name) => name.startsWith(SCOPE));
}

// Bun walks up past a checkout without its own node_modules, so a git worktree under the main
// checkout silently picks up the main checkout's workspace packages.
export async function packagesResolvingOutside(checkout: string): Promise<Escape[]> {
  const root = realpathSync(checkout);
  const src = join(root, "src") + sep;
  const { workspaces } = await Bun.file(join(root, "package.json")).json();
  const importers: [manifest: string, from: string][] = [
    [root, "tests"],
    ...workspaces.map((ws: string): [string, string] => [join(root, ws), ws]),
  ];
  const escapes: Escape[] = [];
  for (const [manifest, from] of importers) {
    for (const name of await scopedDeps(manifest)) {
      let resolved: string;
      try {
        resolved = realpathSync(Bun.resolveSync(name, join(root, from)));
      } catch {
        resolved = "nothing";
      }
      if (!resolved.startsWith(src)) escapes.push({ name, from, resolved });
    }
  }
  return escapes;
}

if (import.meta.main) {
  const root = realpathSync(join(import.meta.dir, "../.."));
  const escapes = await packagesResolvingOutside(root);
  for (const { name, from, resolved } of escapes) {
    console.error(`${name}, imported from ${from}/, resolves to ${resolved}, outside ${root}/src`);
  }
  if (escapes.length) {
    console.error(`fix: cd ${root} && bun install --frozen-lockfile`);
    process.exit(1);
  }
}
