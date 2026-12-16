# Human-at-the-Top

<!-- impeccable:product-schema 1 -->

## Platform

HATT is a cross-platform desktop application built with Tauri. The current build runs on Windows 11 with WebView2 and on Linux with WebKitGTK.

## Users

A developer returns to several local software and game projects after delegating work. The first thing they need to see is which decisions are waiting on them and what work is in progress alongside.

## Product Purpose

Turn early ideas, requests from testing and bugs into reviewable changes. Keep the owner close enough to explain the behavior, find the implementation and tests, and recover unresolved questions a week later.

## Operating Context

The Tauri window owns a local worker and runs the Rust Catch Up CLI. The queue stays available from the system tray. Git holds code and history. Obsidian holds design and decisions. Agent types hold reusable instructions. Connections supply a harness, model and effort. The owner pairs them directly or delegates a choice within an approved set.

## Capabilities and Constraints

The operator approves scope and owns merges. Start a fresh worker for each slice. Limit automatic repair rounds to two. Tie review and checks to a commit. Record missing evidence and unknown usage explicitly. Acknowledging understanding has no effect on merge permission.

## Evidence on Hand

The CLI, its fixture and acceptance tests establish the Catch Up behavior. No completed owner pilot, cost savings or speedup has been established.

## Product Principles

- Show the decision, the evidence and the next action together.
- Keep a path from the original intent to the committed change.
- Put a finite bound on unattended work.
- Separate examples, agent claims, observed results and human decisions.
- Distinguish individual sessions by name. Compare quality, time and usage among similar tasks and keep prior instruction versions identifiable.
