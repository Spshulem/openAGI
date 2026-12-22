# Supervisor inbox and chat verification

Follow-up to #754. Synthetic checkout fixture, iPhone 17 Pro simulator on BuildBot1 (iOS 27.2). Before: d82d6873 with the long action fixture and the test-only Fleet load enabled. After: 1cb10f72 with the notification work in progress. Temporary launch flags selected the destinations directly; these are layout captures, not evidence of gesture routing.

| Surface | Before | After |
| --- | --- | --- |
| Inbox | [Narrow approval, 15 badge](before-inbox.png) | [Two lines, separate Open Chat and Dismiss, 12 badge](after-inbox.png) |
| Chat | [Clipped goal and status, 12 chip vs 15 badge](before-deck.png) | [Readable goal and View decision, both 12](after-deck.png) |
| Thread | — | [Needs you, PR link, decision context](after-detail.png) |

The Simulator captures don't establish physical-device keyboard clearance, large text on Duo, live error recovery, or owner acceptance.

## Notification presentation

[Expanded approval](approval.png) — on the same isolated simulator, the QA harness requested system permission for the unpaired app. XCTest tapped Allow, backgrounded the app, and long-pressed the banner injected by `simctl push` using [the inert payload](../../../mobile/fixtures/approval-smoke.apns). Both Approve and Deny existed in SpringBoard. Neither button was tapped. This verifies the app’s registered category, not production APNs delivery or notification service extension decryption.

## Tap-through verification

XCTest subsequently passed both `testInboxPrimaryHasItsOwnRowAndDeckOpensDecision` and `testAccessibilityTextSizeKeepsRowsAndDecisionReadable` on the same simulator without the direct-navigation arguments. The first test measures the primary button and checks that tapping the deck opens the decision and scrolling reveals Open Agent Chat. The second opens the decision from the list at the largest accessibility text size.

[Decision opened from the deck](decision-small.png) · [Largest accessibility text](ax-small.png)

The decision regression opened the thread, checked each option appeared once, typed a reply into the initially empty field, closed it without sending and verified the detailed, sparse and older decisions. [Reply and keyboard](reply-small.png) · [Dismiss confirmation](dismiss-small.png)
