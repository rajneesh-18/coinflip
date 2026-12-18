# Planted flakes demo

This target has four intermittent defects in small source modules: concurrent balance updates can
lose a write, queue results can follow completion rather than submission order, timestamp-only IDs
can collide, and settings loading returns before its read finishes. The tests call these modules and
assert their intended behavior; they do not choose pass or fail. Random delays imitate input and
output timing. Three stable tests provide non-flaky examples.

Run `node --test` from this directory. In this workspace, 40 plain Node runs measured 21/40
account failures (52.5%), 16/40 queue failures (40%), 22/40 ID failures (55%), and 18/40 settings
failures (45%). Rates vary with machine timing; rerun each `test/*.test.js` 40 times to measure again.
