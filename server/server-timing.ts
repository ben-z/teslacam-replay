import { AsyncLocalStorage } from "node:async_hooks";

type Operation = "resolve" | "list-page" | "list-wait" | "read-text" | "header" | "header-wait" | "preview" | "movie" | "movie-read";

// A hundred concurrent range requests lasting 300 ms each cost the user
// about 300 ms of wall time. Count their union, not 30 seconds of work.
class Activity {
  calls = 0;
  longest = 0;
  private active = 0;
  private since = 0;
  private elapsed = 0;

  start(now: number) {
    if (this.active++ === 0) this.since = now;
    this.calls++;
  }

  end(start: number, now: number) {
    if (--this.active === 0) this.elapsed += now - this.since;
    this.longest = Math.max(this.longest, now - start);
  }

  duration(now: number) {
    return this.elapsed + (this.active ? now - this.since : 0);
  }
}

const requests = new AsyncLocalStorage<RequestTiming>();

export class RequestTiming {
  private readonly started = performance.now();
  private readonly drive = new Activity();
  private readonly operations = new Map<Operation, Activity>();
  private clocks = 0;
  private headerBytes = 0;
  private tails = 0;
  private validatedTails = 0;

  countTail(validated: boolean) {
    this.tails++;
    if (validated) this.validatedTails++;
  }

  countHeaderRange(bytes: number, first: boolean) {
    this.headerBytes += bytes;
    if (first) this.clocks++;
  }

  run<T>(work: () => T): T {
    return requests.run(this, work);
  }

  start(operation: Operation): () => void {
    let activity = this.operations.get(operation);
    if (!activity) {
      activity = new Activity();
      this.operations.set(operation, activity);
    }
    const started = performance.now();
    this.drive.start(started);
    activity.start(started);
    return () => {
      const now = performance.now();
      this.drive.end(started, now);
      activity.end(started, now);
    };
  }

  // Only bounded, numeric aggregates and fixed labels reach the browser.
  // Count in-flight time to response headers, even if FFmpeg keeps working.
  header(): string {
    const now = performance.now();
    const entries = [`app;dur=${(now - this.started).toFixed(1)}`, `drive;dur=${this.drive.duration(now).toFixed(1)}`];
    for (const [key, activity] of this.operations) {
      const description = `count=${activity.calls} max=${activity.longest.toFixed(1)}ms`;
      entries.push(`${key};dur=${activity.duration(now).toFixed(1)};desc="${description}"`);
    }
    if (this.headerBytes) entries.push(`ranges;desc="clocks=${this.clocks} bytes=${this.headerBytes}"`);
    if (this.tails) entries.push(`trailers;desc="checked=${this.tails} strong=${this.validatedTails}"`);
    return entries.join(", ");
  }
}

export function timeDrive(operation: Operation) {
  return requests.getStore()?.start(operation);
}

export function countHeaderRange(bytes: number, first: boolean) {
  requests.getStore()?.countHeaderRange(bytes, first);
}

export function countTrailer(validated: boolean) {
  requests.getStore()?.countTail(validated);
}
