# 4 fixed, 0 fixed in test code, check that no bug is hidden, 0 needs you.
not published
### concurrent balance changes are both applied
Cause: The `changeBalance` function performs an un-synchronized asynchronous read-modify-write operation (`const current = balance` followed by an `await` before updating `balance`).
Control: the original failed 3 of 10 runs under busy with the file of the test.
Proof: the repaired code failed 0 of 300 runs (200 under busy condition, 100 under normal condition).
A fix that does nothing would pass this with a chance of less than 0.1%.
Conditions: failed 385 of 850 busy, failed 362 of 860 normal, failed 339 of 850 order.
Worker model: google/gemini-3.5-flash-lite.
Gate: not run.
Flags: none.
While monitoring: original failed 1066 of 2500, repaired failed 0 of 2500.
Outcome: proved fixed.
### ids created together are unique
Cause: The `createId` function relies on `Date.now()`, which only has millisecond resolution.
Control: the original failed 4 of 10 runs under order with the file of the test.
Proof: the repaired code failed 0 of 300 runs (200 under order condition, 100 under normal condition).
A fix that does nothing would pass this with a chance of less than 0.1%.
Conditions: failed 407 of 850 busy, failed 440 of 860 normal, failed 425 of 850 order.
Worker model: google/gemini-3.5-flash-lite.
Gate: not run.
Flags: none.
While monitoring: original failed 1249 of 2500, repaired failed 0 of 2500.
Outcome: proved fixed.
### concurrent job results retain submission order
Cause: The queue implementation uses `Promise.all` with `results.push(result)` inside an asynchronous map, causing jobs that finish faster (due to random timeout durations) to push their results into the arr
Control: the original failed 7 of 10 runs under normal with the file of the test.
Proof: the repaired code failed 0 of 300 runs (200 under normal condition, 100 under normal condition).
A fix that does nothing would pass this with a chance of less than 0.1%.
Conditions: failed 344 of 850 busy, failed 355 of 860 normal, failed 326 of 850 order.
Worker model: google/gemini-3.5-flash-lite.
Gate: not run.
Flags: none.
While monitoring: original failed 1004 of 2500, repaired failed 0 of 2500.
Outcome: proved fixed.
### settings load completes before callers read them
Cause: The `loadSettings` function in `src/settings.js` does not await the asynchronous promise returned by `read()` before completing its execution and resolving its own internal delay (`setTimeout`).
Control: the original failed 5 of 10 runs under busy with the file of the test.
Proof: the repaired code failed 0 of 300 runs (200 under busy condition, 100 under normal condition).
A fix that does nothing would pass this with a chance of less than 0.1%.
Conditions: failed 345 of 850 busy, failed 351 of 860 normal, failed 365 of 850 order.
Worker model: google/gemini-3.5-flash-lite.
Gate: not run.
Flags: none.
While monitoring: original failed 1036 of 2500, repaired failed 0 of 2500.
Outcome: proved fixed.
3 stable tests had no failures.
## Run facts
Total test runs: 89120.
Running time: 25200 seconds.
Monitoring test results: 87500.
Crashes survived (resumes): 0.
Infrastructure failures: 0.
Model calls: 50.
Tirion: 50 model requests; input tokens 509835; output tokens 2084.
Zero failures in 300 runs means a failure rate probably below 0.01 (95% confidence), not zero.