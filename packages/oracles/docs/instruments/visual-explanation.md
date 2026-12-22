# Visual explanation

In the spirit of Bret Victor’s work, ask **what is the engineer doing in
their head that the page could do for them?** Draw that relationship.
Start with the part of their account that surprised them. Let the system
and the question suggest the form. A few lines in chat can be enough.

If they are remembering what was true before a change, leave it in view.
Give each row a stable place and let the reader see its path through the
system. If a request can finish while interest in the data continues,
draw both lifetimes against the same events. Place what the caller sees
beside the state that explains it.

If they are asking “what if?”, put the assumption within reach. Let them
move the event they suspect and see the consequence change in place.
Keep the original alongside it. If the history feels abstract, let them
try the action in a small working example. Make clear what runs real
code, what replays a recording and what is simulated.

If they are trying to judge a repair, let them move from the whole set
of changed histories to one familiar case without losing their place.
Show the edit where its effect first appears. Follow it to the next
action a user takes. Can they see whether the difference disappears,
accumulates or reaches anyone at all?

Cover the headline. What can the reader still discover from the picture?
Label the marks where they appear. Keep the essential contrast visible
before any interaction. When the developer notices something unexpected,
let that observation guide the next experiment or view.

## When the same view has two futures

Can you find two moments that look identical to the reader, yet give
different answers to the same next action? That pair can be the whole
explanation. Name the surprise in the headline.

Start with the reader’s vocabulary. Which rows can I see? Can I save?
Name the action and exactly when you look again. Group the recorded
histories by what the reader sees just before it. Within each group,
compare the outcomes. Keep the caller’s observation separate from the
oracle’s verdict. Sometimes only the verdict changes.

Take a group with two answers. Which fact did the view leave out?
Try splitting on one recorded fact at a time, then pairs. With a small
TLA+ model you can do the same over reachable states. Check the paths
against the real code. A split that works on these runs might be a proxy.
Change that fact alone if possible. If a path never reached the action,
it can’t tell you what the action did.

Draw a statechart the reader can follow with a finger. Start at the
shared view. Fork into the two histories, putting the missing fact in
the same place on each branch. Label the arrows with the action, then
show both results side by side or on aligned paths. Let the reader see
where they converge again, if they do. Use separate marks for a hidden
distinction and a step forward in time.

If an interactive view helps, let the reader hide the extra fact or move
one event. Keep the comparison legible at rest. If the data gives you
no fork, show the evidence you have and leave the question open.

## When to consult Bret Victor's work

Pick the example that addresses the difficulty you have now. The applications
to oracles below are suggestions. The linked works are optional.

- **You can see the output but cannot tell where it came from.**
  [Seeing Spaces](https://worrydream.com/SeeingSpaces/) explores what a
  workspace could show about a running system. Use the poster to sketch
  three views of one row. Where is it stored now? How did it get there?
  Which delivery orders would have kept it? Keep the row in view across all three.
- **The aggregate hides the exception, or the trace hides the pattern.**
  In [Up and Down the Ladder of Abstraction](https://worrydream.com/LadderOfAbstraction/),
  follow the car, its whole trajectory and the family of trajectories as
  steering changes. Notice how to get back to the car at a particular turn.
  Give a reader the same route from a cluster of failures to the exact event.
- **The reader has to replay the program mentally.**
  In [Learnable Programming](https://worrydream.com/LearnableProgramming/),
  compare “Make flow tangible” with “Make flow visible”. Scrubbing lets you
  inspect a moment. Leaving a trail lets you notice a repeated pass.
  Keep the whole trail when showing the state at one step.
- **The reader keeps switching tabs to compare answers.**
  Study the train timetable in [Magic Ink](https://worrydream.com/MagicInk/).
  Its geometry lets the eye find crossings. Put the same keys in the same
  positions across repairs so overlap is visible before anyone clicks.
- **A diagram shows the components but says little about their behavior.**
  See the circuit and signal-processing demonstrations in
  [Media for Thinking the Unthinkable](https://worrydream.com/MediaForThinkingTheUnthinkable/).
  Try putting each tab's observed row history inside its place in the
  ownership diagram. Select a commit and highlight it in every view.
- **The chart types you know hide the important distinction.**
  Watch [Drawing Dynamic Visualizations](https://vimeo.com/66085662) and
  consult the [notes on sub-pictures and measurements](https://worrydream.com/DrawingDynamicVisualizationsTalkAddendum/).
  Draw a single subscription by hand. Let its endpoints come from acquisition
  and release events. Repeat that drawing for each subscriber. What pattern
  appears when one never releases?
- **Testing an idea requires rebuilding the example.**
  In [Inventing on Principle](https://vimeo.com/906418692), watch the game
  replay the same player input after a change to the jump. Hold a history
  fixed and let the reader change one decision beside its consequence.
  Make it easy to undo the change and inspect the first divergence.
- **The explanation still asks a person to remember too many facts.**
  In [The Humane Representation of Thought](https://dynamicland.org/2014/The_Humane_Representation_of_Thought/),
  look at how maps and physical models use abilities people already have.
  Give two engineers a stable place to point to the disputed event, move it
  and compare the result with the original still in sight.
