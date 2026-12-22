---
'@tanstack/oracles': patch
---

Explore and Design now show what a caller would see before asking a developer to choose a behavior. Predictions and requests to investigate leave the potential law open until the developer explicitly approves it. An optional guide draws on Bret Victor’s work to make the behavior visible.

Explore, Design and Evaluate Review now explain a potential law on a caller's example and ask for approval in a later message, after the developer replies. A new `oracles-explain` skill interviews the developer, shows the smallest contrast, and asks at most one decision question. Where its pointer files are installed, the developer can run `/oracles-explain` at any time. The other skills load it when the developer keeps asking about a promise. Setup adds its instruction line (`AGENTS.md` template 8), and can add its pointer files.

Explore no longer shows a "What I'll find out next" list before it probes, or asks "Is this a bug, or is it intended?" about each possible bug. It waits only when it needs the developer's input, and an `observed` or `open` rule stays a limit, listed with the open design questions, instead of going to the developer as a question.
