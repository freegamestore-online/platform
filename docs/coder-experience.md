# FGS Coder experience

Tracked by [platform#549](https://github.com/freegamestore-online/platform/issues/549).
Implementation and release evidence belong on its linked feature issues; this
document describes the behavior, not a deployment assertion.

## Prompt runs and activity

Each accepted prompt receives a server-generated run ID. History records its
timing, outcome, response, changed files, observed compliance checks and publishing
state separately. “Run finished” means the agent stopped; publishing and checks
have their own evidence. Older prompts without records retain an unknown outcome.
The latest 50 runs are retained, each limited to 40 tool activities, 50 changed
paths and 64 KiB of serialized UTF-8 data.

Tool labels show safe file names and, for searches, short queries, match/file
counts and bounded file/line references. Raw tool arguments, source snippets,
credentials and provider configuration are not public activity payloads.

Unsent prompts remain in memory on the current device, scoped to the account and
game. They retain the selected non-secret model configuration. An uncertain
connection or a busy session requires recovering the existing run before retrying;
the queue must not silently replay a prompt.

## Draft preview

The Draft view renders the saved workspace before publishing. The Published view
continues to show the deployed game. A draft is not a production build or evidence
that sign-in, payments or installation work in the published game.

Each account/session receives an isolated preview origin. The host serves only
three fixed public runtime assets from the Console's Pages deployment. Source
arrives through a parent-validated MessagePort; creator cookies and vault keys are
not passed to the frame or dependency CDNs. Its connection policy allows only
the isolated origin and the public dependency/compiler CDNs, blocking production
account and API calls. Test those actions in the Published view. The draft frame
cannot navigate the parent, submit forms, open a microphone or embed other frames.

The authenticated agent supplies bounded, revisioned source snapshots. Local
IndexedDB recovery is scoped to the account/session. Compile errors are untrusted
observations and apply only to the exact source revision that produced them.
Unsupported project layouts or unavailable dependencies show a preview error;
publishing remains a separate action through the normal production workflow.

Release acceptance currently qualifies canvas, grid and Phaser. Qualification of
the remaining engines is tracked in [#556](https://github.com/freegamestore-online/platform/issues/556).
The manual **Diagnose all preview engines** Actions workflow retains those
extended checks without deploying; Pixi and Babylon still need preview
compatibility work. This does not change the engines available for production builds.

## Voice

Voice choices are available in Studio Settings and Profile:

| Mode | Execution | Setup and cost |
| --- | --- | --- |
| Browser | Browser speech synthesis | Uses installed browser/system voices; no platform API call |
| API | Agent Worker, then OpenAI narration | Requires the creator's own OpenAI vault key; billed by the provider |
| Kokoro | Dedicated browser Worker | Explicit model download; approximately 92 MB for CPU or 326 MB for GPU |

Kokoro model, tokenizer and voices use one immutable revision. Model code is
loaded only after an explicit Load action. A warm model is reused for subsequent
speech, with one next chunk prepared during playback. Speed depends on the device;
the UI reports time to first audio. Switching away or stopping active inference
terminates the Worker. Cached model files can remain in the browser.

API speech has bounded input, rate/day/character quotas, one active request per
account and a 45-second generation deadline. Stop sends a separate, owner-scoped
cancellation request because a browser HTTP/1 abort alone may leave generation
running. If the account cookie has already changed, the old cancellation is
rejected rather than applied to the new account; the original deadline still
applies. Database records contain usage/lease/cancellation metadata, not narration
text or audio. Platform complimentary AI keys never fund voice.

Voice output does not enable a microphone or voice activity detection. Mode,
API voice and local model preferences are stored for the account in this browser;
they are not synchronized across devices. Local model readiness belongs to the
current page session.

## Independent store ownership

The FAS VibeCode implementation is the reference for these capabilities, but FGS
owns its code, authentication, storage, SDK integration, game starters and release
workflow. FGS must not depend on production FAS endpoints to run its Coder.

Builds, packaged browser checks and production deployments run on GitHub Actions
from main. Runtime tests use fixture accounts/providers and unpublished starter
sources. They must not spend creator API credit or publish a real game.
