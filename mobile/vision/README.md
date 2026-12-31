# OpenAGI for Apple Vision Pro (prototype)

A native visionOS client for a paired OpenAGI hub. It compiles the iPhone app's
protocol, storage, networking and dictation code in place; see `project.yml`.

```sh
cd mobile/vision
xcodegen generate
open OpenAGIVision.xcodeproj   # run on the Apple Vision Pro simulator
```

Debug builds take `--demo meet|setup|chat|ping|talk` to show sample data without
a server. Add `--ui-testing --ui-dictation-fixture` with `talk` to simulate speech.

`scripts/make-icon.swift` rebuilds the layered icon from the iPhone app's icon.

## Not done yet

- **Pings while the app is closed.** The hub's live connection stops when visionOS
  suspends the app. That needs push (APNs), as on iPhone.
- **App Review.** Reviewers need a way in without a server; the demo is debug-only.
- **Real-device checks:** microphone, on-device dictation, sound and placement.
- Attachments, older history pages, and multi-question decisions (use iPhone or Mac).
