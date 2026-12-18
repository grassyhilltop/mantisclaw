# Moving MantisClaw into Fast Eyes

The owner's plan (17 Dec 2026): develop the agent here, and when it is good, bring it into
[grassyhilltop/fast-eyes](https://github.com/grassyhilltop/fast-eyes) so that https://grassyhilltop.github.io/fast-eyes/
has it too. Nothing below is done yet; this is the checklist for when the owner says go.

## What moves

| From this repository | To Fast Eyes | Notes |
|---|---|---|
| `mantis/*.js`, `mantis/mantis.css` | `mantis/` | `actions.js` describes Fast Eyes' own controls, so it belongs next to the page; `dev.html` (the stand-in page) can stay here |
| the MantisClaw parts of `index.html` (its header lists them, edits 3 to 8) | `index.html` | see "The page" below |
| `server/`, `guard/`, `policy/`, `colab/`, `tools/`, `nemoclaw/`, `.devcontainer/`, `tests/` | stay here | the page links to this repository for the server, the notebook and the sandbox |

## The page

This repository's `index.html` is Fast Eyes commit 4af5891 plus the edits listed at its top. In Fast Eyes:

1. Drop edit 1 (`<base href="/fast-eyes/">`) and edit 6's handler for `#` links: on its own site the page needs neither.
2. Keep edits 3, 4 and 6's script tags, with paths relative to Fast Eyes (`mantis/...`) instead of `/mantisclaw/mantis/`.
3. Decide with the owner on edit 2 and 5 (title, heading and intro): on Fast Eyes the title may stay "Fast Eyes", with
   the agent as one section of the intro.
4. Keep edit 7 (the webcam starts only when asked) and edit 8 (cloud mode's hook in `processFrame`).
5. The notebook's link points at `grassyhilltop.github.io/mantisclaw/#u=…&k=…`: add Fast Eyes' address to
   `policy/mantis_policy.json`'s allowed origins and let the notebook print a link for either page (a `PAGE` setting).
6. Fast Eyes and MantisClaw share one origin (grassyhilltop.github.io), so the link, the token in session storage and
   the cursor's place in local storage already work on both; nothing to migrate.

## Tests

`tests/e2e/a_page.js` loads the page from a local copy of both repositories; give it a `PAGE_URL` for Fast Eyes and
run the three suites against it before merging there. The server tests do not change.

## Order

1. Bring Fast Eyes' newer commits into this repository's copy first (the header's "To update" line), so the two
   pages are the same Fast Eyes.
2. Open a branch in Fast Eyes with the files above; run the suites against it; the owner checks the page; merge.
