# Upstream and Maintainer Strategy

The existing community Hermes Browser Extension includes attached-tab control, scoped leases, approvals and connection management. Hermes itself ships `computer_use` backed by `cua-driver`. Avoid a competing rewrite of these systems.

## Recommended PR sequence

1. Propose a shared-control protocol RFC to Hermes + extension maintainers: independent local stop and action outcome semantics; ask for design feedback before large PRs.
2. Introduce non-breaking action receipts and explicit `uncertain` status in a standalone control layer.
3. Demonstrate exact send approval and stale-action rejection in a mock tab.
4. Add a controlled foreground transition adapter with permissions, while preserving background mode.
5. Add voice barge-in, pointer highlight tied to verified targets, and real user testing.
6. Package an installation experience only after security and platform capability gates pass.

## Acceptance argument

- Clear gap: seamless *human takeover and resumption across browser + native desktop*, not another generic chat bar.
- Respect existing user privacy and explicit tab attach rules; don't widen scope silently.
- Minimal, incremental, tested diffs rather than a wholesale fork.
- Show the brutal demo and the failure-injection suite.
- Label the project unofficial until upstream maintainers accept integration.

## Sources

- https://github.com/abundantbeing/hermes-browser-extension
- https://hermes-agent.nousresearch.com/docs/user-guide/features/computer-use
- https://github.com/vercel-labs/agent-desktop
- https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging
- https://aisel.aisnet.org/thci/vol12/iss3/1/
