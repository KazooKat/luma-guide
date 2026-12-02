import type { Job } from '../../data/types';

type Change = NonNullable<Job['payChange']>;

/** Whether the change's window is over: dueBy is its last day, counted in UTC to the end of that day. */
export function payChangeDue(c: Change, now = Date.now()): boolean {
  return Boolean(c.dueBy) && new Date(`${c.dueBy}T23:59:59Z`).getTime() < now;
}

/** A pay change staff have announced but nobody has read in game yet (payChange in data/jobs-meta.json). */
export function PayChange({ job }: { job: Job }) {
  const c = job.payChange;
  if (!c) return null;
  const due = payChangeDue(c);
  return (
    <section class="callout warn pay-change" aria-label={`Announced ${job.job} pay change`}>
      <h3>{due ? `${job.job} pay was due to change ${c.due}` : `${job.job} pay changes ${c.due}`}</h3>
      <ul class="facts plain compact">
        {c.lines.map((line) => <li key={line}>{line}</li>)}
      </ul>
      <p class="note">
        Announced by Luma staff on {c.announced}.{' '}
        {due
          ? <>That date has passed, but the numbers on this page were last read before it, so they don't include the change. They get updated once the new pay is read from <code>/jobs browse</code>.</>
          : <>The numbers on this page are from before the change, and get updated once the new pay is read from <code>/jobs browse</code>.</>}
      </p>
    </section>
  );
}
