# Vendored OpenCode sources

Copied from OpenCode (https://github.com/anomalyco/opencode, MIT), tag **v2.4.4**,
commit **5b84793faccfc258d866080ae3d9bdc3586c6ae9**, by a read-only sparse checkout.

Every file below is **byte-identical** to the file at that tag: the sha256 column is checked by
the workspace's tests. No vendored file is edited. Code that adapts them lives outside `vendor/`.

## Layout

| Directory | Upstream | What it is for |
|---|---|---|
| `opencode-ui/` | `packages/ui/` | Components, styles and the desktop theme resolver and themes, plus the bun test JSX preload |
| `opencode-util/` | `packages/util/` | `uuid.ts`, imported by the dialog stack |
| `opencode-theme/` | `packages/theme/` | The terminal theme resolver (`migrateV1NewDesigns`, `parseThemeDocument`, `resolveThemeDocument`) |
| `opencode-tui-themes/` | `packages/tui/src/theme/` | The terminal theme files |

The `opencode-ui/` set is the transitive import closure of the components the dashboard uses: button,
icon-button, icon, text-input, field, select, checkbox, switch, radio, tabs, dialog (and the dialog
stack), menu, popover, tooltip, toast, keybind, badge, avatar, divider, loader, search-list and
segmented-control. It also holds the theme resolver (`theme/resolve.ts`, `theme/v2/*`, `color.ts`,
`types.ts`), the base and token styles, and the component styles that only `styles/index.css`
imports (`popover.css`, `checkbox.css`, `tabs.css`).

## Left out

- **The runtime theme provider:** `theme/context.tsx`, `machine.ts`, `swatch.ts` and the app's
  `oc-theme-preload.js`. They write inline `<style>` and `<script>`, which the dashboard's CSP blocks.
  The same resolver runs unchanged at build time instead.
- **The style aggregators:** `styles/index.css` and `styles/tailwind/index.css`. They import katex
  and about 25 component styles the dashboard doesn't use, and `@source` OpenCode's app paths.
- **Fonts:** `assets/fonts/Inter.ttf` is replaced by `@fontsource-variable/inter` 5.3.0, which is the
  same Inter 4 family as woff2 subsets. OpenMono and JetBrains Mono are left out: the mono stack
  falls through to the system monospace font.
- **The TUI glue:** `packages/tui/src/theme/index.ts`, `v1.ts`, `resolve.ts` and `color.ts`. They
  run only inside the terminal resolver, from an OpenCode clone (see "Terminal themes").
- **Themes with a known copyleft licence**, listed in THIRD_PARTY_NOTICES.md: `modus` (GPL-3.0,
  desktop) and `zenburn` (GPL, desktop and terminal). Every other theme OpenCode ships is included
  under its MIT licence.
- **The terminal theme `lucent-orng`**: its backgrounds resolve to fully transparent, so it has no
  colour to show.
- **Tests, labs and other locales:** all `*.test.ts`, `*.lab.tsx`, and every i18n locale but `en`.

## How the dashboard uses them

- **Import aliases.** The vendored files import each other through OpenCode's package names. Both
  `tsconfig.json` (`paths`) and `vite.config.ts` (`resolve.alias`) map them, so no import is
  rewritten:

  | Specifier | File |
  |---|---|
  | `@opencode/ui/icon` | `opencode-ui/src/icons/icon/icon.tsx` |
  | `@opencode/ui/icon-button` | `opencode-ui/src/actions/icon-button/icon-button.tsx` |
  | `@opencode/ui/tooltip` | `opencode-ui/src/overlays/tooltip/tooltip.tsx` |
  | `@opencode/util/uuid` | `opencode-util/src/uuid.ts` |

- **Styles.** `src/styles/index.css` is adapted, not vendored: it keeps the layer order and imports
  of `packages/ui/src/styles/index.css` for the vendored files only, copies lines 21-23 (the
  motion variants) and 27-101 (the `@theme` block) of `styles/tailwind/index.css` verbatim, and
  points `@source` at this package.
- **Build-time patch, outside `vendor/`.** solid-sonner 0.3.1 (a dependency, not vendored) appends
  a `<style>` when it loads, which the CSP blocks. `vite/solid-sonner.ts` turns that off and
  throws if the patched text ever changes; the package's own `solid-sonner/styles.css` is imported
  instead.
- **Test preload.** `opencode-ui/test/solid-jsx.ts` is kept as the reference. Under Bun 1.4.5 its
  transpiler drops the JSX runtime import, so `src/test/solid-jsx.ts` is the same file with
  `autoImportJSX: true` added.
- **Type checking.** The workspace uses packages/ui's compiler flags (`strict`, `noUnusedLocals`,
  `isolatedModules`). The vendored code does not pass `noUncheckedIndexedAccess` or
  `verbatimModuleSyntax`, so the dashboard does not use them either. `opencode-theme/` is left out
  of type checking: it needs `@opentui/core` and `effect`, which this repository does not install.
  It is the reviewed copy of the terminal resolver, which runs only from an OpenCode clone (see
  "Terminal themes").

## Desktop themes

`themes/desktop.ts` runs the vendored `resolveThemeVariant`/`themeToCss` and
`resolveThemeVariantV2`/`themeV2ToCss` at build time and writes the same declarations OpenCode's
ThemeProvider writes into its inline `<style>` (`getThemeCss` in `theme/context.tsx`), under
`:root[data-theme='<id>'][data-color-scheme='<mode>']`, plus the `<html>` background it sets
(`resolveRootHex`). The Vite plugin `vite/themes.ts` emits one stylesheet per theme as
`assets/themes/<id>-<sha256 of the CSS, 8 hex>.css`, with the terminal themes alongside.

## Terminal themes

OpenCode's TUI resolves a terminal theme with `parseTheme(source, name, { newDesigns })` and
`resolveThemeDocument(document, mode)` (`packages/tui/src/context/theme.tsx`, `loadTheme`).
`new-designs` is on unless the user's config turns it off, so v1 theme files go through
`migrateV1NewDesigns`. A theme with one palette is painted in that palette whatever the mode.

That resolver needs `@opentui/core` (Bun FFI with native binaries) and `effect`, which this
repository does not install. So it runs only when OpenCode is bumped, and its output is committed:

- `themes/tui-resolved.json`: for each of the 32 terminal themes and each requested mode, the mode
  painted and every resolved token as hex, plus `@dialog.<token>` for the tokens the dialog view
  changes. A capture of the real v2.4.4 TUI (opencode and tokyonight, dark and light) matched it.
- `themes/generated/tui-<name>.css`: `themes/tui-mapping.ts` applied to that JSON by
  `bun themes/generate.ts`. A test checks the committed files equal the mapping of the JSON, and
  every value equals the token it names.
- `themes/generated/mono.css`: Mono, from our own `themes/mono.json` through the same mapping.

The mapping was first written against the v1 theme keys; each v1 key is now replaced by the token
the TUI paints it as:

| v1 key | Resolved token | Why |
|---|---|---|
| `background` | `background.base` | the screen |
| `backgroundPanel` | `background.raised.base` | `migrateV1NewDesigns` step 700 |
| `backgroundElement` | `background.raised.high` | step 600; the TUI's prompt panel |
| `backgroundMenu` | `background.raised.max` | step 500 |
| `text`, `textMuted` | `text.base`, `text.muted` | |
| `primary` | `hue.interactive.400` | the anchor of the interactive hue |
| `accent` | `hue.accent.400` | |
| `secondary` | `categorical.0.400` | the first categorical hue: `secondary`'s when it has one |
| `error`, `warning`, `success`, `info` | `text.feedback.<kind>.base` | |
| `border` | `border.base` | |
| `borderActive` | `scrollbar.base` | where the migration puts it |
| `borderSubtle` | `background.raised.max` | no token of its own; the step just below `border` |
| `selectedListItemText` | `text.action.destructive.base` | the migration's text on a filled colour |
| `diff*`, `markdown*`, `syntax*` | `diff.*`, `markdown.*`, `syntax.*` | same names |

One exception: `surface-raised-stronger-non-alpha`, the popover and standard menu surface, takes
`@dialog.background.base`, the colour the TUI paints dialogs. packages/ui has no other variable of
its own for overlays: `dialog.css` paints `--v2-background-bg-layer-01`, which inputs, tooltips and
toasts share. Overlays, shadows and the scrim copy oc-2's values (`OPENCODE_CONSTANTS`).

### Bumping OpenCode

1. Fetch the new tag into the read-only reference clone, and note its commit.
2. Re-vendor: copy each file in the table below from the new tag, add or drop files as the import
   closure changes, update the sha256 column and the tag and commit at the top, and byte-compare
   every file against `git show <tag>:<path>`. Update `TAG` and `COMMIT` in
   `themes/prepare-tui-resolver.sh` and the `opencode` field in `themes/resolve-tui.ts`.
3. Regenerate the terminal themes. Step a copies OpenCode's code (git archive) and installs its
   dependencies with install scripts off; it runs no OpenCode code. Step b runs it, and refuses to
   run outside a private network namespace:

   ```sh
   themes/prepare-tui-resolver.sh <opencode-clone> <scratch-dir>   # a
   unshare -rn themes/resolve-tui.sh <scratch-dir>                 # b
   bun themes/generate.ts
   ```

4. Run the workspace tests: the checksums, desktop and terminal themes, Mono's contrast.
5. Redo the TUI capture proof: run the new release in the private namespace and compare what it
   paints with `themes/tui-resolved.json`.

## Deviations from OpenCode's package versions

- **happy-dom and @happy-dom/global-registrator 21.0.4**, not OpenCode's 20.11.1 and 20.0.11. Those
  fail `bun audit --audit-level=high`: GHSA-834v-8h66-3h79 and GHSA-c8p4-j97h-3vg8.
- **OpenCode's dependency patches are not applied.** OpenCode patches solid-js 1.9.17 (re-entrant
  `cleanNode`) and @kobalte/core 0.13.13 (submenu pointer grace) through `patchedDependencies`. The
  dashboard uses no submenus. Revisit at the swap, or as soon as a test reproduces the solid-js
  cleanup bug.

## Files

| File (under `vendor/`) | Upstream path at v2.4.4 | sha256 |
|---|---|---|
| `opencode-theme/LICENSE` | `LICENSE` | `625f0f619133f89bbbb2abe37369613dfa1885eba1e50d02170deb62bb42cb6b` |
| `opencode-theme/src/tui/color.ts` | `packages/theme/src/tui/color.ts` | `883431527552c07dc0e2e792ae89e866a04672c989c2b1ed3dc5c470ba5e0c8c` |
| `opencode-theme/src/tui/expand.ts` | `packages/theme/src/tui/expand.ts` | `81bb29439e3e321d6ff396c8ebe7c696054f297678cba497d8a73d3928cbffcc` |
| `opencode-theme/src/tui/index.ts` | `packages/theme/src/tui/index.ts` | `aafadc2ac488bf97b30e06b62ef92d5f5ee0de602508896383964a835e705468` |
| `opencode-theme/src/tui/resolve.ts` | `packages/theme/src/tui/resolve.ts` | `8f2f4c5bd7dd92e56956647b176722dda0253ef7ae7933a0d25ebfabed9540dc` |
| `opencode-theme/src/tui/schema.ts` | `packages/theme/src/tui/schema.ts` | `8c738b1bfcb7f4f799be353f2d2c067d4dc65659c837647ec34675748c06dd76` |
| `opencode-theme/src/tui/select.ts` | `packages/theme/src/tui/select.ts` | `9ddc24b4e03043457355320a2dbea5c5e891838593b3496ff5f3eb7b0f1ea1e3` |
| `opencode-theme/src/tui/syntax.ts` | `packages/theme/src/tui/syntax.ts` | `3d990f713a959589112afd276cd5b3805f48b6e403ffb1b44c510e2a2325ac8d` |
| `opencode-theme/src/tui/types.ts` | `packages/theme/src/tui/types.ts` | `8bfba88c046c78b13f147a67f7adc4dd85448d9748a9f753bcb1ced6a1b439a7` |
| `opencode-theme/src/tui/v1-migrate-new-designs.ts` | `packages/theme/src/tui/v1-migrate-new-designs.ts` | `ea4d9427fcc5c2e9e2f50211ea3139e72250cea81f5e34938893dc1aa385634f` |
| `opencode-theme/src/tui/v1-migrate.ts` | `packages/theme/src/tui/v1-migrate.ts` | `bbadfad45369d7aeea02f8db9dfc751b297cd00b45e2f1661a080f54223aa061` |
| `opencode-theme/src/tui/v1.ts` | `packages/theme/src/tui/v1.ts` | `16c2f0d6e91f3eeb90249b141705f211a13d8e6c0e270388ca40687745cb43ce` |
| `opencode-tui-themes/LICENSE` | `LICENSE` | `625f0f619133f89bbbb2abe37369613dfa1885eba1e50d02170deb62bb42cb6b` |
| `opencode-tui-themes/assets/aura.json` | `packages/tui/src/theme/assets/aura.json` | `3877fc874509286f934bc99d053ed158279623fae8747f61e588a342fc1ffa59` |
| `opencode-tui-themes/assets/ayu.json` | `packages/tui/src/theme/assets/ayu.json` | `c6f22767ad334e1b1b071fb4027a707b869a36a13627dee28961b49ef7a379df` |
| `opencode-tui-themes/assets/carbonfox.json` | `packages/tui/src/theme/assets/carbonfox.json` | `e75eca27f53a2274f82fc6767883d8b67988e9788da26dc408f67f562df4d55c` |
| `opencode-tui-themes/assets/catppuccin-frappe.json` | `packages/tui/src/theme/assets/catppuccin-frappe.json` | `f05740e3f637840caec38ed77368ee20e24d8c8e191c08f5c56eb04a627b58d8` |
| `opencode-tui-themes/assets/catppuccin-macchiato.json` | `packages/tui/src/theme/assets/catppuccin-macchiato.json` | `1f8ed24b6d5ce9ebee68f5af0bc0c3e62e0347f36958c3364703816802c1ecee` |
| `opencode-tui-themes/assets/catppuccin.json` | `packages/tui/src/theme/assets/catppuccin.json` | `28c0a4c96604b480e7e041699f8fdd7e8a586c82a8fd903d674ed08ad44b39db` |
| `opencode-tui-themes/assets/cobalt2.json` | `packages/tui/src/theme/assets/cobalt2.json` | `08f33731f2d3434e874d8c431d6410bb8ebcc6c642dc890d0a0d3b21b5b1c607` |
| `opencode-tui-themes/assets/cursor.json` | `packages/tui/src/theme/assets/cursor.json` | `ba025a1cb28d1b510b5855a1bc8c14a03e09ddd849fade8d30477752c3b46441` |
| `opencode-tui-themes/assets/dracula.json` | `packages/tui/src/theme/assets/dracula.json` | `c721f9a3fb2ed273d0ffd8acdc5fd6c0a4d974d837ea80a19f619738055a319a` |
| `opencode-tui-themes/assets/everforest.json` | `packages/tui/src/theme/assets/everforest.json` | `67ff970d72877d9e827a01560ba8727f7ff1cf6c7cadf4b9213aae4b026e1970` |
| `opencode-tui-themes/assets/flexoki.json` | `packages/tui/src/theme/assets/flexoki.json` | `73047c4544f190d6de213e1194057facdcf8fb7b84007084e2fbe86246d9893c` |
| `opencode-tui-themes/assets/github.json` | `packages/tui/src/theme/assets/github.json` | `b0cd4a988115e7705dd52cab0ea18464ffdfe76bad2a0a1e817c12839849c53d` |
| `opencode-tui-themes/assets/gruvbox.json` | `packages/tui/src/theme/assets/gruvbox.json` | `749d91f778a9aa7419c5a9fa4e1117c0b8fa6d8907fa867156af3f35f7323eab` |
| `opencode-tui-themes/assets/kanagawa.json` | `packages/tui/src/theme/assets/kanagawa.json` | `9aa73db869c3bd4b2fdd3181b91635f5185382284526b39c62f06d394b3f3839` |
| `opencode-tui-themes/assets/material.json` | `packages/tui/src/theme/assets/material.json` | `d987cc3d31797617b4a517e46b26cddba46ed56fecc276fa1a778b2274914d1f` |
| `opencode-tui-themes/assets/matrix.json` | `packages/tui/src/theme/assets/matrix.json` | `77136eadbd19690dfbad154d1695d6893b96f383a77b8ace232082078196c541` |
| `opencode-tui-themes/assets/mercury.json` | `packages/tui/src/theme/assets/mercury.json` | `cfa03a5f745636085d5b98e4d212efe31a4b3245c7b2236ee2463ffd180ee4a5` |
| `opencode-tui-themes/assets/monokai.json` | `packages/tui/src/theme/assets/monokai.json` | `f0623af87201c4d2cd6874ca8bfb41d1949c68f22a03811a8ad56450fc3bed0a` |
| `opencode-tui-themes/assets/nightowl.json` | `packages/tui/src/theme/assets/nightowl.json` | `18cad6067ccfd42cfc2d3c249fe90d44a8f99f20b8e1fb5372ad1a37c16de83f` |
| `opencode-tui-themes/assets/nord.json` | `packages/tui/src/theme/assets/nord.json` | `2a4074516dcb08080cd97694884809a0d047063c894b71ed03a5ce20eb561284` |
| `opencode-tui-themes/assets/one-dark.json` | `packages/tui/src/theme/assets/one-dark.json` | `92c07adf68ebd34c3b804b69dc24cd4e8ad6d71573e9239493cbbf86bb51fc70` |
| `opencode-tui-themes/assets/orng.json` | `packages/tui/src/theme/assets/orng.json` | `db9e776dc081944aa950936a170b5f1ad2898ff1daa543aeff492dd788c6134e` |
| `opencode-tui-themes/assets/osaka-jade.json` | `packages/tui/src/theme/assets/osaka-jade.json` | `f26d302b9ca61ac2131f89d89e20b86eb903f38b42a24bad8e31287ab0fba510` |
| `opencode-tui-themes/assets/palenight.json` | `packages/tui/src/theme/assets/palenight.json` | `baf6bb21968a70a9c85a8881f43cb207d9f8167e5c2854896075e28bcfe6b00c` |
| `opencode-tui-themes/assets/rosepine.json` | `packages/tui/src/theme/assets/rosepine.json` | `549e7aa10e75bcc39e8469bcfacca97681860856c439d509a140ba6fefe66988` |
| `opencode-tui-themes/assets/solarized.json` | `packages/tui/src/theme/assets/solarized.json` | `ebcbc744c069429afb8fa5c7146833de03b097ef9eb46cdbe2179c2b73f3e9fa` |
| `opencode-tui-themes/assets/synthwave84.json` | `packages/tui/src/theme/assets/synthwave84.json` | `7b7d0c5d5203046eccc3b49934ed89dab8a407be3fe0af081453fb7d905d80c0` |
| `opencode-tui-themes/assets/tokyonight.json` | `packages/tui/src/theme/assets/tokyonight.json` | `8dd2620d45535dc6297343b684e81ec00add795edd1f6b6f9396421fd90aa75f` |
| `opencode-tui-themes/assets/v2/opencode-classic.json` | `packages/tui/src/theme/assets/v2/opencode-classic.json` | `2673cbe2e68c6eb8ae5477f6f06fd1676331084385017acbd3f367107bebe9f1` |
| `opencode-tui-themes/assets/v2/opencode.json` | `packages/tui/src/theme/assets/v2/opencode.json` | `20a044b1cd9a1b601f13682cf8753be551675ac15024cb53a29637c5b448a3a5` |
| `opencode-tui-themes/assets/vercel.json` | `packages/tui/src/theme/assets/vercel.json` | `094eeb863e762cdb9aea2c32c3e4813973c9bbb90f7d8196da180d781544fd1b` |
| `opencode-tui-themes/assets/vesper.json` | `packages/tui/src/theme/assets/vesper.json` | `4e6eb4fceed17999ed1f8189ad24ed192370abf9ec2d37c56c5f401148c449d0` |
| `opencode-ui/LICENSE` | `packages/ui/LICENSE` | `625f0f619133f89bbbb2abe37369613dfa1885eba1e50d02170deb62bb42cb6b` |
| `opencode-ui/src/actions/button/button.css` | `packages/ui/src/actions/button/button.css` | `8fe9bdae607024661adb40453c8a694ebd5bc759a03d871c443f929f13326d3f` |
| `opencode-ui/src/actions/button/button.tsx` | `packages/ui/src/actions/button/button.tsx` | `0c9d7fb1edc70e5cd8d0cb7398a62205e1467c902e38d1bbe6630a62693382a8` |
| `opencode-ui/src/actions/icon-button/icon-button.css` | `packages/ui/src/actions/icon-button/icon-button.css` | `fb60c089281e8c3285d037834b7579856fc0abfda026fb9c73b34b9b94d3a4d7` |
| `opencode-ui/src/actions/icon-button/icon-button.tsx` | `packages/ui/src/actions/icon-button/icon-button.tsx` | `62c655ce05212fc52aeb54ae38e4b012ea4159e9c4cb959b333a7f7642b7931e` |
| `opencode-ui/src/actions/submit.css` | `packages/ui/src/actions/submit.css` | `3689e826117e731ee80c8afd3f62d36aefceef36656f593b7a917d016baa7d89` |
| `opencode-ui/src/components/menu-scroll.css` | `packages/ui/src/components/menu-scroll.css` | `ca344611bcee18ef4baec4851f7c4c8fdaaacfc9114a278725c8e30ea3f908e0` |
| `opencode-ui/src/components/menu-scroll.tsx` | `packages/ui/src/components/menu-scroll.tsx` | `e3eedb939f73b0b37bfb7cca426c71e6809737fa5a2ecdc37b89657c99c0b6b7` |
| `opencode-ui/src/components/popover-machine.ts` | `packages/ui/src/components/popover-machine.ts` | `5f491de9c6a3f659e041e60b627eea8b6367efc099c945fc58e9870dcfbf9d18` |
| `opencode-ui/src/components/popover.css` | `packages/ui/src/components/popover.css` | `9d374d38098f48c5b6caab2f4d6d2e50fa98b71f9ff78ca7a825047c8475fb01` |
| `opencode-ui/src/components/popover.tsx` | `packages/ui/src/components/popover.tsx` | `b9c934f1d0a9fd5cfc011a47594d7fd5dd6405b0d3c710a821986a14e1a2e68e` |
| `opencode-ui/src/components/scroll-view-machine.ts` | `packages/ui/src/components/scroll-view-machine.ts` | `aada4af38ae896339edcad2e868bd43c8d681f71e5415cf445cf3577fb588c20` |
| `opencode-ui/src/context/dialog-machine.ts` | `packages/ui/src/context/dialog-machine.ts` | `2b9d0c0a69445548ada50b281b3fd6a06d53dcc7da325de64ab758e5285e130f` |
| `opencode-ui/src/context/dialog.tsx` | `packages/ui/src/context/dialog.tsx` | `b34d4c726b6de0a109ad67a26ee11cebee41281cce2627889ded5485b3da8198` |
| `opencode-ui/src/context/i18n.tsx` | `packages/ui/src/context/i18n.tsx` | `4240256c1957a749f7736105e9245af4cb23845505717dcc822effef987428fe` |
| `opencode-ui/src/context/overlay-focus.tsx` | `packages/ui/src/context/overlay-focus.tsx` | `2584e6b8e8ad06d47f7d84988c4a60dbabca55354f72369fb39c8ae6e314e531` |
| `opencode-ui/src/data-display/avatar/avatar.css` | `packages/ui/src/data-display/avatar/avatar.css` | `29b5e0758b908b56438af9de815f14ab1a0aad9550b913ba1389552b906bda2d` |
| `opencode-ui/src/data-display/avatar/avatar.tsx` | `packages/ui/src/data-display/avatar/avatar.tsx` | `59b28e30435230658fd94ab8e80349aae3d8fab2bee275530cbd857afac498a2` |
| `opencode-ui/src/data-display/badge/badge.css` | `packages/ui/src/data-display/badge/badge.css` | `a2f501a3188fcb359c7c8c3d77902b8b65e0a1974817a538651ce8a978b48d81` |
| `opencode-ui/src/data-display/badge/badge.tsx` | `packages/ui/src/data-display/badge/badge.tsx` | `6b48b39dce303260d1f986744e1f753357e919fa2171167103f2ccf12c736e0f` |
| `opencode-ui/src/data-display/keybind/keybind.css` | `packages/ui/src/data-display/keybind/keybind.css` | `64a0ecd77eda049cf3f8f9375909b6812cef7fa3a60deefe677649ae55ffecbf` |
| `opencode-ui/src/data-display/keybind/keybind.tsx` | `packages/ui/src/data-display/keybind/keybind.tsx` | `ebd649ac2f51d84ba0450065ddde8145a457f06439c9c8bae9ee149b45a945ae` |
| `opencode-ui/src/feedback/loader/loader.css` | `packages/ui/src/feedback/loader/loader.css` | `8ada81dd3c851f98aa13327910c5a0fff31cba7300c5600b9092770647d38c2e` |
| `opencode-ui/src/feedback/loader/loader.tsx` | `packages/ui/src/feedback/loader/loader.tsx` | `86785d352a2036b11d5f6e694604fafebd802175f64b9ca11858b0939ad466c8` |
| `opencode-ui/src/feedback/toast/description.ts` | `packages/ui/src/feedback/toast/description.ts` | `a387feeb9c84853c2cc69718c20a7d1b554bcb5db81c39d917e6b48052537bd4` |
| `opencode-ui/src/feedback/toast/machine.ts` | `packages/ui/src/feedback/toast/machine.ts` | `398729cbfc4ab4acd586763ca9c487bde8ecc157dc260856b506ed95363856ea` |
| `opencode-ui/src/feedback/toast/toast.css` | `packages/ui/src/feedback/toast/toast.css` | `7cbe330d3ac4ddb2a52bc7fb069f4e8f6eebee5574e8a9e76991b3110a934a27` |
| `opencode-ui/src/feedback/toast/toast.tsx` | `packages/ui/src/feedback/toast/toast.tsx` | `9e55ff72aba650bb5f0a1a81f507442f6857a3671b78a19a42e7d2cf4e45b226` |
| `opencode-ui/src/forms/checkbox/checkbox-compact.css` | `packages/ui/src/forms/checkbox/checkbox-compact.css` | `b02468cb58182b00bb5693e50eb14ebb23b955b424ea9e7d9ae37674cef36648` |
| `opencode-ui/src/forms/checkbox/checkbox.css` | `packages/ui/src/forms/checkbox/checkbox.css` | `b6fb6fa32014e8809c673d5514ef0f9e973434d597ca8230d689e81490154acd` |
| `opencode-ui/src/forms/checkbox/checkbox.tsx` | `packages/ui/src/forms/checkbox/checkbox.tsx` | `5680512f9ddaa5acae968c14c435c477196861b2a97d487aad827e01b8be1f27` |
| `opencode-ui/src/forms/field/field.css` | `packages/ui/src/forms/field/field.css` | `aa66b7c6166177b17d7bed078df8676c0b40809df23f6ce77390191d2bdccb03` |
| `opencode-ui/src/forms/field/field.tsx` | `packages/ui/src/forms/field/field.tsx` | `b5401ae1861b3bb8362a1542e80a67ddd6eae47c0f08a860b2e774a1afb8a19f` |
| `opencode-ui/src/forms/radio/radio.css` | `packages/ui/src/forms/radio/radio.css` | `73087cad5ad6cf6451e5a628e851b9b6e99f8c4abaae80f08ac4985311ac4b97` |
| `opencode-ui/src/forms/radio/radio.tsx` | `packages/ui/src/forms/radio/radio.tsx` | `9491146c121d0a53a4c73ba58fbaa027abb779a8f32ab59f624e4edfb6d0362a` |
| `opencode-ui/src/forms/search-list/navigation.ts` | `packages/ui/src/forms/search-list/navigation.ts` | `2e2bd9289bb24c7cdaf217769b19c3427c0ec0cc8a2eb81148d9cb6158920cb9` |
| `opencode-ui/src/forms/search-list/search-list.css` | `packages/ui/src/forms/search-list/search-list.css` | `c513740674e441d589c0a10dbc2f0bb0d0d8b18a506fbaf2a82388979b1efbba` |
| `opencode-ui/src/forms/search-list/search-list.tsx` | `packages/ui/src/forms/search-list/search-list.tsx` | `dfcd0dca36a85c74e7405449032c545a2b6d3b95244eba5921b8506a497aa32a` |
| `opencode-ui/src/forms/select/machine.ts` | `packages/ui/src/forms/select/machine.ts` | `bf8cdfb963287b288616b69aeb6a131797614143623174901c5b302bb2a05468` |
| `opencode-ui/src/forms/select/select.css` | `packages/ui/src/forms/select/select.css` | `8114a226f894a7cecfa78033837ec23ce3875963beed069d4cd80221e7ab0ace` |
| `opencode-ui/src/forms/select/select.tsx` | `packages/ui/src/forms/select/select.tsx` | `81f61b70ff8d11bb5800d40acfa46d1e9f89369740bc3c2f24c3e2f1c6ef6070` |
| `opencode-ui/src/forms/switch/switch.css` | `packages/ui/src/forms/switch/switch.css` | `97c31e1bb8453fc779a611af6ac9cdb5c0d8c8dd60aa0a4cae3b3a12a80a9573` |
| `opencode-ui/src/forms/switch/switch.tsx` | `packages/ui/src/forms/switch/switch.tsx` | `1f6fbc5877de6931aba2c4e7d2fe66426b354006745e4f63b52dd95192154a54` |
| `opencode-ui/src/forms/text-input/text-input.css` | `packages/ui/src/forms/text-input/text-input.css` | `a067ab0eefe51dc83178451dcc529a486fa87389faef09a89e503e2426e0e814` |
| `opencode-ui/src/forms/text-input/text-input.tsx` | `packages/ui/src/forms/text-input/text-input.tsx` | `41ec359374e58281fa68f80840d4cd2f714c240ebaa35e89ad7a666a7bffd610` |
| `opencode-ui/src/forms/typeahead/controller.ts` | `packages/ui/src/forms/typeahead/controller.ts` | `9bab4f99ad2ebec2a6c7a8d429da462a7cd625abb06f1ffa2626263618b38f96` |
| `opencode-ui/src/hooks/spin-phase.ts` | `packages/ui/src/hooks/spin-phase.ts` | `82b49685c6fa367650990f981c6889615592ab14fb7ee5dd8216cb3595052689` |
| `opencode-ui/src/i18n/en.ts` | `packages/ui/src/i18n/en.ts` | `d57653d494dc298219a70da2f7e0de6af56effb72468ee7c01d6cbb19dcc30f4` |
| `opencode-ui/src/icons/catalog.ts` | `packages/ui/src/icons/catalog.ts` | `74dbb1aadbcd3e81fd8318da6cdbfb02d7bbc268a6c978d576a84fd03d487b53` |
| `opencode-ui/src/icons/icon/icon.css` | `packages/ui/src/icons/icon/icon.css` | `2c8f42e86f3cdd3340c7c720470cb005a8a4f3a7fc1c2ca647552c9f5b6a69fb` |
| `opencode-ui/src/icons/icon/icon.tsx` | `packages/ui/src/icons/icon/icon.tsx` | `3f73b666a38e685df387c0a4bb648851c877b097d09b4b1d9ee2a90fef7f49c9` |
| `opencode-ui/src/icons/registry.ts` | `packages/ui/src/icons/registry.ts` | `bc2a93f8104fa018d319345aa77f366adf49aaadf051003a075d7db92c16d5d9` |
| `opencode-ui/src/layout/divider/divider.css` | `packages/ui/src/layout/divider/divider.css` | `dd4d8e8ec43e792436bcb65f1a4e26ce618143bdcfd56e2ec019a96d5fd72eee` |
| `opencode-ui/src/layout/divider/divider.tsx` | `packages/ui/src/layout/divider/divider.tsx` | `3879ceb34198f8435abf19e030b50dc13c3a0d094ce4742eab7e7b18350d4df1` |
| `opencode-ui/src/motion/index.ts` | `packages/ui/src/motion/index.ts` | `59e9c4953e59596b3d734bcb109a0df4d59c00bca96a37be451cbfa642fd0a46` |
| `opencode-ui/src/motion/loop.ts` | `packages/ui/src/motion/loop.ts` | `ec3cf15fe021d1e40b00b84471540b4908a0982038656b9c1b18ff65dd2a41d4` |
| `opencode-ui/src/motion/reduced.ts` | `packages/ui/src/motion/reduced.ts` | `3de0bc53a1851842aa436c6bb4d3d3568869c2dcf0b81016fa7d69b9a0bb5b15` |
| `opencode-ui/src/motion/slider.ts` | `packages/ui/src/motion/slider.ts` | `46fb74167cb57aa1ca572c7b8183d29a690232781d5c59d537fec1fb6069a3cd` |
| `opencode-ui/src/motion/spring.ts` | `packages/ui/src/motion/spring.ts` | `3f1efcb59acc151ddabec76fe359658fa1e9f618a77bf80811a50ac3630362cc` |
| `opencode-ui/src/motion/velocity.ts` | `packages/ui/src/motion/velocity.ts` | `ba7635908ad578cf7b42dc6057246cb285ec053bf92283023e39cfac41f013ca` |
| `opencode-ui/src/motion/waapi.ts` | `packages/ui/src/motion/waapi.ts` | `dc185dff41fdb3e9753fa7bc3e8677c3802aeb5191890e573c282f7199c1bec1` |
| `opencode-ui/src/navigation/menu/machine.ts` | `packages/ui/src/navigation/menu/machine.ts` | `c4744da6765bcb2b92b18608224a80feabf395f8bac7035712cf17d83e3f9ac2` |
| `opencode-ui/src/navigation/menu/menu.css` | `packages/ui/src/navigation/menu/menu.css` | `61cb0a63ad0d8ce3ce2753d916f35abf1427db8664c5da3f25be354df2200c8e` |
| `opencode-ui/src/navigation/menu/menu.tsx` | `packages/ui/src/navigation/menu/menu.tsx` | `67138290a5d1de54aa1ed53b353322e19bd4b01e19648baae2f15b40f3c7b223` |
| `opencode-ui/src/navigation/menu/submenu-machine.ts` | `packages/ui/src/navigation/menu/submenu-machine.ts` | `a31b26e2ee509909b5136c8fcd3c544518d7caa48523254b197da0c894091e00` |
| `opencode-ui/src/navigation/segmented-control/machine.ts` | `packages/ui/src/navigation/segmented-control/machine.ts` | `e408498a5dc648c311090918bc05789277171c6b4c7bbedec8d78fefa19a84f2` |
| `opencode-ui/src/navigation/segmented-control/segmented-control.css` | `packages/ui/src/navigation/segmented-control/segmented-control.css` | `de16cd857ada5b5b9f49ccbd95c1729c306497604866df42ad0bb1c1ff3a89e1` |
| `opencode-ui/src/navigation/segmented-control/segmented-control.tsx` | `packages/ui/src/navigation/segmented-control/segmented-control.tsx` | `b8f4e8bab4a9c897df5e058ee61e9d0bb6147d870b9aecbd73f70871ce4a381c` |
| `opencode-ui/src/navigation/tabs/tabs-current.css` | `packages/ui/src/navigation/tabs/tabs-current.css` | `b546d9b63276fa7e22c28e8cbe7d1deb34ab1dfeec755900d914fc4da4b26718` |
| `opencode-ui/src/navigation/tabs/tabs.css` | `packages/ui/src/navigation/tabs/tabs.css` | `2ce677332702ff2275838f22ae3193dbf46da80ae0002ceb17bdad459780a4ac` |
| `opencode-ui/src/navigation/tabs/tabs.tsx` | `packages/ui/src/navigation/tabs/tabs.tsx` | `04b2c54ef8e4ace07842dc6ac30a77d0bbaf002b09ea39cd68dd4cbb5917bd4d` |
| `opencode-ui/src/overlays/dialog/dialog.css` | `packages/ui/src/overlays/dialog/dialog.css` | `b50ff53985d9a5281f395f4a19c3063e2feaa13e0db07b8282e9c779af49777f` |
| `opencode-ui/src/overlays/dialog/dialog.tsx` | `packages/ui/src/overlays/dialog/dialog.tsx` | `caa84cbb8e9ab784a27ee2ca9300b2d8eba84ca3491413f3844dcc92afc68d2b` |
| `opencode-ui/src/overlays/tooltip/machine.ts` | `packages/ui/src/overlays/tooltip/machine.ts` | `d6e58a4e0b9871b570c3e66b9be29ea53bf6d08e260929e762e81c6e9a31392c` |
| `opencode-ui/src/overlays/tooltip/tooltip.css` | `packages/ui/src/overlays/tooltip/tooltip.css` | `16db4e92c7fcd2dfe2bfe682a88b52ff24bf3fbb3cfff83c4fb5f0b65875c890` |
| `opencode-ui/src/overlays/tooltip/tooltip.tsx` | `packages/ui/src/overlays/tooltip/tooltip.tsx` | `e2590a3a57e5459d50a232b956552c9db37d804d7a1d1c80da5509621d80f7e3` |
| `opencode-ui/src/styles/animations.css` | `packages/ui/src/styles/animations.css` | `5326f9256ce9c5198646071e18fd20f0510573c6aad82ff2ad4f20345d5bc4a6` |
| `opencode-ui/src/styles/base.css` | `packages/ui/src/styles/base.css` | `65f2e1be9364abba7917c465a6980d01eaf197698f429c5083c7292fd33ca705` |
| `opencode-ui/src/styles/colors.css` | `packages/ui/src/styles/colors.css` | `8e50ecd25429974864267a165d49a1c8d461d4f078e3a80ec5e351b19114a6db` |
| `opencode-ui/src/styles/scrollbar.css` | `packages/ui/src/styles/scrollbar.css` | `9f66f0d9a082d36fed26981a51c7d4dff4fcd1bc653c8816c7d8f68fba233678` |
| `opencode-ui/src/styles/tailwind/colors.css` | `packages/ui/src/styles/tailwind/colors.css` | `9019a68b1d35d1cc0998aa313d80e4d59f77a40c3b397798387367629592ff02` |
| `opencode-ui/src/styles/tailwind/utilities.css` | `packages/ui/src/styles/tailwind/utilities.css` | `763dd5957ced6af3ca53427f6ef4ca74fad405d5cae54489a1dc8d485178de51` |
| `opencode-ui/src/styles/theme.css` | `packages/ui/src/styles/theme.css` | `295757860ab2cf427c461f669f96c1f93698a16c974ae74236a9c553ae561a11` |
| `opencode-ui/src/styles/tokens/colors.css` | `packages/ui/src/styles/tokens/colors.css` | `2c45b6fc9efef86c634050290af44edde0aac110baad4e38dadc15a17cde90eb` |
| `opencode-ui/src/styles/tokens/index.css` | `packages/ui/src/styles/tokens/index.css` | `58a4259bda161bdc751700dcd22516b19be0b208fe7ba0888ea2b94e0e510dae` |
| `opencode-ui/src/styles/tokens/theme.css` | `packages/ui/src/styles/tokens/theme.css` | `f3cbcafd0cdd5ae36dc4bdd2bcdc12cbd405659a0f228a085c4625ad590ce15b` |
| `opencode-ui/src/styles/utilities.css` | `packages/ui/src/styles/utilities.css` | `53041faf8212ba2f246b2c844134804f202e2faa8c3740922f261f7e9ba5663b` |
| `opencode-ui/src/theme/color.ts` | `packages/ui/src/theme/color.ts` | `a99828ce51aa6459bd295ddf0c3b434002a3168a47659347075eb90c71d08c0e` |
| `opencode-ui/src/theme/resolve.ts` | `packages/ui/src/theme/resolve.ts` | `7ea25fa9f2404fef45240090948a26695eaa42925f67b81ac9b21713cb2dfa97` |
| `opencode-ui/src/theme/themes/alabaster.json` | `packages/ui/src/theme/themes/alabaster.json` | `1e905e3251b91c0b51410a6e448136277af89c2e3e1d36aa324de0d425ac3eb7` |
| `opencode-ui/src/theme/themes/amoled.json` | `packages/ui/src/theme/themes/amoled.json` | `b8ba9240562271886316793f6d9a434e68a0c61619b6c19392ad565ca65cdd14` |
| `opencode-ui/src/theme/themes/aura.json` | `packages/ui/src/theme/themes/aura.json` | `f20339f59f58c8b36889af721187ac436a874002c015e2633c83a05e7aa93023` |
| `opencode-ui/src/theme/themes/ayu.json` | `packages/ui/src/theme/themes/ayu.json` | `0434a6741c2b3a2ff35926fb44777435c3415ac5381241e7587cf44d7913df7b` |
| `opencode-ui/src/theme/themes/carbonfox.json` | `packages/ui/src/theme/themes/carbonfox.json` | `9a9e068e77b4ec1c4cfe99aa105134b4285446463ff5497c342ccb61a751f781` |
| `opencode-ui/src/theme/themes/catppuccin-frappe.json` | `packages/ui/src/theme/themes/catppuccin-frappe.json` | `17a6bfa978f5a4213ef449d2d826881df5bc23b82ba41de4e735dc9a631ae427` |
| `opencode-ui/src/theme/themes/catppuccin-macchiato.json` | `packages/ui/src/theme/themes/catppuccin-macchiato.json` | `51f8041681397de46c34e20d1b6aa9251744227f65ec5917684e1e7467abc6aa` |
| `opencode-ui/src/theme/themes/catppuccin.json` | `packages/ui/src/theme/themes/catppuccin.json` | `cecfcfbdac27a5bc639e48635f54851d3032d9644e145407c0cff48990bffa47` |
| `opencode-ui/src/theme/themes/cobalt2.json` | `packages/ui/src/theme/themes/cobalt2.json` | `ccf9c55ce631528e43bb86b123274530d233396367c8e22b9c02a89ad26c8f9c` |
| `opencode-ui/src/theme/themes/cursor.json` | `packages/ui/src/theme/themes/cursor.json` | `060e03b672f85362894c89c70a6de526a7e4f50694447174b127dcd84813c463` |
| `opencode-ui/src/theme/themes/cyberdream.json` | `packages/ui/src/theme/themes/cyberdream.json` | `22302a566ecd65524d7bb4e7d5a88699be63d9f434931059392340e7c9af370d` |
| `opencode-ui/src/theme/themes/dracula.json` | `packages/ui/src/theme/themes/dracula.json` | `9c516d7921f679ed0f8afee9dede95e5876a08edb8451ae25946802974199ef2` |
| `opencode-ui/src/theme/themes/dune.json` | `packages/ui/src/theme/themes/dune.json` | `fad2789dfdd9f6b18af1e61fd531617fd87e5c74cd2b82b08d847f7906175da1` |
| `opencode-ui/src/theme/themes/eink.json` | `packages/ui/src/theme/themes/eink.json` | `acdc607f01d534f25d1c37cb75824af52db2b0f5eeaf2bf854259810e23a2435` |
| `opencode-ui/src/theme/themes/espresso.json` | `packages/ui/src/theme/themes/espresso.json` | `ebed9b08b0bd30da868ce18567a794c200679fd898088bae6ebf811ca34183ba` |
| `opencode-ui/src/theme/themes/everforest.json` | `packages/ui/src/theme/themes/everforest.json` | `0a0b93c09bcc56694d48e8b95a684d73d8965251d113498cb860bf4469fa5008` |
| `opencode-ui/src/theme/themes/flexoki.json` | `packages/ui/src/theme/themes/flexoki.json` | `dbe718d93fe7ca339fbe0efff16d77c9e85ce86db3f7f1c1b0176833c69801b2` |
| `opencode-ui/src/theme/themes/github.json` | `packages/ui/src/theme/themes/github.json` | `37fbc8e16b9dc4f35f077d1e2d35dcfe046d6d2a5dc53b350480fe35b3cede20` |
| `opencode-ui/src/theme/themes/gruvbox.json` | `packages/ui/src/theme/themes/gruvbox.json` | `e4474fdcc5078ac996f82d413bfbcd5baaca0f4373f0e205ed91e488f8b5a3d0` |
| `opencode-ui/src/theme/themes/kanagawa.json` | `packages/ui/src/theme/themes/kanagawa.json` | `622b7f0988715f9413dc13a72946cbd5bfd8274dd0c6d63a0c1d2e4bbc627d21` |
| `opencode-ui/src/theme/themes/lucent-orng.json` | `packages/ui/src/theme/themes/lucent-orng.json` | `e2847eee4c1ed4724886fb277bd185e4ed7e3c7e60d4c5c86dd9c2e8cafc6584` |
| `opencode-ui/src/theme/themes/material.json` | `packages/ui/src/theme/themes/material.json` | `6135ebd0edae32dd342127a949e41f0e3281b6b0c0e0f4e540d95ee4f741194b` |
| `opencode-ui/src/theme/themes/matrix.json` | `packages/ui/src/theme/themes/matrix.json` | `124efe4b3d6f3e1667c728d6bcff41b2df01a32944ce5c7fd2fc7cbf478eddb5` |
| `opencode-ui/src/theme/themes/mercury.json` | `packages/ui/src/theme/themes/mercury.json` | `22dce5716fd60a461d259fa08da49c9293479303106dce7ab6f240ec52249eaf` |
| `opencode-ui/src/theme/themes/monokai.json` | `packages/ui/src/theme/themes/monokai.json` | `45051b9c86ab7fcfb92aae3af0d4843dd328de9a4fdca920349a583ceee0673b` |
| `opencode-ui/src/theme/themes/nightowl.json` | `packages/ui/src/theme/themes/nightowl.json` | `5d393305d645b358731557036e5460d538c86699c238141873f427c5189c898b` |
| `opencode-ui/src/theme/themes/nord.json` | `packages/ui/src/theme/themes/nord.json` | `49907a964a803830cac519746e7f14c22ba7012ad3ee2a3d6c28fd6207f589f6` |
| `opencode-ui/src/theme/themes/oc-2.json` | `packages/ui/src/theme/themes/oc-2.json` | `a19d574546349678c4ae6e5784678dd035be477a5f644405574d94871d4edc81` |
| `opencode-ui/src/theme/themes/one-dark.json` | `packages/ui/src/theme/themes/one-dark.json` | `4d5a632a292b30c41c31778b60f8003355543cb223891c8e760f7ce2fc813862` |
| `opencode-ui/src/theme/themes/onedarkpro.json` | `packages/ui/src/theme/themes/onedarkpro.json` | `7f5465fef667eb98f5df6b537c8f0afd0393246b62d01541d0ce574f14e1df3d` |
| `opencode-ui/src/theme/themes/orng.json` | `packages/ui/src/theme/themes/orng.json` | `34edfe0da73238c4202920f6733478b697a3a37956e1a1c0ce11cbfcf75911df` |
| `opencode-ui/src/theme/themes/osaka-jade.json` | `packages/ui/src/theme/themes/osaka-jade.json` | `d303c820ffc16694878733461560a24c161c871c1e9f17ffb8a58ec15ce27005` |
| `opencode-ui/src/theme/themes/oxocarbon.json` | `packages/ui/src/theme/themes/oxocarbon.json` | `2cdcdfc0179ab0003cc59ced911cf64929df482aac5cfe3984800af33e5bd0ef` |
| `opencode-ui/src/theme/themes/palenight.json` | `packages/ui/src/theme/themes/palenight.json` | `198668cc937a520f6b7bfbfe6197b00bc72aceecf7375d637c1956d71999e388` |
| `opencode-ui/src/theme/themes/poimandres.json` | `packages/ui/src/theme/themes/poimandres.json` | `8cb525112fd0c1b575ceb313c9661f8229ff0cbc8fda1e9b1c55bcc62c0da7e0` |
| `opencode-ui/src/theme/themes/rosepine.json` | `packages/ui/src/theme/themes/rosepine.json` | `d0b2e8cd8231202ac94b21e257a45062b0689a837434b9b39cc39b44628f6fc6` |
| `opencode-ui/src/theme/themes/sakura.json` | `packages/ui/src/theme/themes/sakura.json` | `edc48156332435873986141f46b35f64115b2dc3a074a05613356cd33c6fce2a` |
| `opencode-ui/src/theme/themes/shadesofpurple.json` | `packages/ui/src/theme/themes/shadesofpurple.json` | `a42656fdc4c682b38b231a3741824c7455a213104dd4ac827c1371466026d86f` |
| `opencode-ui/src/theme/themes/solarized.json` | `packages/ui/src/theme/themes/solarized.json` | `01b2b63619f2fc67b45c193fc672a9215c446f768c25ca49a964d75ccb847b51` |
| `opencode-ui/src/theme/themes/synthwave84.json` | `packages/ui/src/theme/themes/synthwave84.json` | `ec0ddbbb735d842aa7b52e010138e6ac86b94ab86503f27b953c71f4a0b42e65` |
| `opencode-ui/src/theme/themes/tokyonight.json` | `packages/ui/src/theme/themes/tokyonight.json` | `9539b11bc6bf58d1d9a31c96ad6d80fed466596ab1f5917297da93ca47f869b3` |
| `opencode-ui/src/theme/themes/vercel.json` | `packages/ui/src/theme/themes/vercel.json` | `e45e767a0dd8850734289bae163dd9fcbaec9290f6a351d6765d5e7da8f02153` |
| `opencode-ui/src/theme/themes/vesper.json` | `packages/ui/src/theme/themes/vesper.json` | `1d6087ae9ab7942610c151ffe79de2026ccefddac578842bb2e0dbfa85e15602` |
| `opencode-ui/src/theme/themes/vscode.json` | `packages/ui/src/theme/themes/vscode.json` | `2afe54edb0b1508e76cb08b72b5a3406d93e64ae4f6303b4b598bf25f75cd7b6` |
| `opencode-ui/src/theme/themes/witchhazel.json` | `packages/ui/src/theme/themes/witchhazel.json` | `43bf02f775a969fc55c9cf7585a035c82047c1cbf63420be047dff1f8f756d71` |
| `opencode-ui/src/theme/types.ts` | `packages/ui/src/theme/types.ts` | `b507b5e90b3a538f4e17a8e660f9d13bec0bd631d4948ecf9bfd8fa7a808b4e4` |
| `opencode-ui/src/theme/v2/avatar.ts` | `packages/ui/src/theme/v2/avatar.ts` | `0de7cea92e1674c407121acc9becf57e182dad898b2a414b3b1964618f854865` |
| `opencode-ui/src/theme/v2/default-primitives.ts` | `packages/ui/src/theme/v2/default-primitives.ts` | `5a6d348fb643ee9834e0a6bdbfaee0bec50fb3d78c270ae370098be6097e66b3` |
| `opencode-ui/src/theme/v2/foreground.ts` | `packages/ui/src/theme/v2/foreground.ts` | `d7ac76904b053a417a56e04e7d46a13af80acf0c5f104c5584d6940bcaae0376` |
| `opencode-ui/src/theme/v2/mapping.ts` | `packages/ui/src/theme/v2/mapping.ts` | `b38d93dbafc47bc242c81c2d03facdcb5a4f434300c06f50b9e6b1b1258dcd37` |
| `opencode-ui/src/theme/v2/resolve.ts` | `packages/ui/src/theme/v2/resolve.ts` | `1981ebc6fbf35d5cb6bae7334523c231289a0cc1aad62e4ac43999080e7f545a` |
| `opencode-ui/test/solid-jsx.ts` | `packages/ui/test/solid-jsx.ts` | `865c657a37bd2763d2d2913ed21594be695e3cba4c746ba2539f59d579c6a06f` |
| `opencode-util/LICENSE` | `LICENSE` | `625f0f619133f89bbbb2abe37369613dfa1885eba1e50d02170deb62bb42cb6b` |
| `opencode-util/src/uuid.ts` | `packages/util/src/uuid.ts` | `2c93d63a03d8344f6633ca4d7e75c44cf97f44f382356f01d6e371c98ab6e6a5` |
