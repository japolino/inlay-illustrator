# Streaming regressions in Lumiverse

Run these before shipping a change to Simultaneous mode. The tests load the built extension into Lumiverse’s virtualized MessageList, exercise its Markdown and HTML display passes and use the host’s Spindle DOM helper. Playwright sends wheel, touch and keyboard input to Chromium. A fake transport supplies job events and fixed-color images. The test server runs locally and has no connection to a user’s chats, providers or credentials.

## Run the suite

Use Python 3.10 or newer with Playwright, Bun, Node and a Lumiverse frontend checkout with its dependencies installed. The checkout needs `tests/message-list-server.mjs` and its display-hold fixture. The suite was exercised with Lumiverse revision `c22db50e6`. By default the runner looks for `../frontend` relative to the Inlay repository. Use `--frontend PATH` for another checkout.

```sh
bun install --frozen-lockfile
bun run build
python -m pip install playwright
python -m playwright install chromium
python tests/stream-browser/runner.py --label desktop
python tests/stream-browser/runner.py --label phone --cards bubble --width 394 --height 852
```

Use `--chrome PATH` to select an installed Chrome executable. The default checks the standard Windows Chrome path, then Playwright’s installed Chromium. Run a smaller set to investigate a failure.

```sh
python tests/stream-browser/runner.py --label stress --repeat 3 --trace --cpu 3 edgeTight pendingMove postGesture newSwipe handoff
python tests/stream-browser/runner.py --label baseline --bundle PATH_TO_OLD_FRONTEND --observe handoff
```

## What the checks catch

- **Reading position** is measured relative to the top of the scroll container. During stationary cases the target paragraph must stay within two CSS pixels on every sampled frame. During gestures the tests account for intentional movement. A reader at the bottom must stay there, while a reader just above it must remain free to scroll.
- **Image continuity** is checked by decoded result ID, including the gap between the stream and save jobs, late native images, display rewrites, delayed replies, retries and partial batches. A saved image must be clickable. Deletion, cancellation and switching swipes must release old images.
- **Isolation** covers visible versus hidden card assets, ordinary HTML, shadow roots, evicted rows, chat changes and extension teardown.

Results go to `.cache/stream-stability/` under the repository. The command returns a failure status for any broken check unless `--observe` was used. The optional `--trace` switch also records call sites for programmatic scroll changes. Compare the JSON samples with the matching `.writes` file to see whether a change came from the host, Inlay or an input gesture.

The optional `measure` case times the source reading-position helper against a long reply. The optional `illustration` and `comic` replays require local sandbox WorkerHost event captures in the cache. They are excluded from the default suite. Keep captures, logs and user data out of release packages.
