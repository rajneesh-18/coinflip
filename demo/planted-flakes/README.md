# Planted flakes demo

This target contains four intermittent failures based on realistic timing, shared-state, ordering,
and clock assumptions, plus stable tests. Failures are intentional and illustrate the workload
Coinflip is designed to measure. The planted tests randomise their delays so the races show up
often.

Run the suite directly with `node --test` from this directory.
