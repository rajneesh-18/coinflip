export async function runInOrder(jobs) {
  const results = [];
  await Promise.all(jobs.map(async (job) => {
    const result = await job();
    results.push(result);
  }));
  return results;
}
