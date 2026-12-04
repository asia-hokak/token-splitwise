# Third-party notices

## OpenCode

The colour themes offered in the dashboard, other than Mono, derive from
OpenCode's GUI themes: https://github.com/anomalyco/opencode, tag v2.4.1,
commit 6f05140, files `packages/ui/src/theme/themes/*.json`, resolved with
its `packages/ui/src/theme/resolve.ts`, `v2/resolve.ts` and `color.ts`.

Files that derive from it:

- `src/dashboard/src/styles/theme.css`: every `[data-theme]` block (Mono's
  `:root` and `.dark` blocks are ours).
- `src/dashboard/scripts/opencode-themes.ts`: the generator that writes those
  blocks; it loads OpenCode's resolver from a local clone at run time.

OpenCode's licence, as it appears in the repository's `LICENSE` at that tag:

```text
MIT License

Copyright (c) 2025 opencode

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Upstream palettes

Many of OpenCode's themes are adaptations of other colour schemes. None of
OpenCode's 36 theme files carries a notice of its own, and the repository at
v2.4.1 has no per-palette licence or notice file. The palettes below are
widely documented as MIT-licensed; their licence texts were not checked
against upstream for this file, so treat each line as unverified and see the
link for the exact text and copyright holder.

- Catppuccin (themes `catppuccin`, `catppuccin-frappe`,
  `catppuccin-macchiato`): MIT, unverified.
  https://github.com/catppuccin/catppuccin
- Nord (theme `nord`): MIT, unverified. https://github.com/nordtheme/nord
- Dracula (theme `dracula`): MIT, unverified.
  https://github.com/dracula/dracula-theme

The other themes' upstream projects and licences were not identified or
checked.
