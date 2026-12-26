# OpenAGI for Apple Vision Pro: plan

1. **Reuse, don't fork.** A separate XcodeGen project (`mobile/vision`) compiles
   the iPhone app's `Protocol`, `Store`, `Transport` and dictation sources in
   place, plus `SupervisorChannelsKit`. The iPhone project is not changed.
2. **Chat window.** Shared Supervisor and Agent history from the paired hub, with
   the composer in an ornament.
3. **Ambient presence.** A small volume the person places in their room. It
   shows what the agent is doing, pops up when a decision needs them, and takes
   dictation. Nothing is sent without an explicit confirmation.
4. **Spatial onboarding.** Glass windows, ornaments and the 3D agent; no
   custom bordered screens.
5. **Icon.** A `.solidimagestack` with artwork on separate layers. PrismPlay's
   front layer is blank, so its icon has no depth.
6. **Verify.** Build and run on the visionOS simulator, capture screenshots,
   open a draft PR. No merge, deploy or App Review submission.
