import { AsyncLocalStorage } from "node:async_hooks";

type Operation = "resolve" | "list-page" | "list-wait" | "read-text" | "header" | "header-wait" | "preview" | "movie" | "movie-read";
type GatewayOperation = "list" | "header" | "media" | "metadata";

// Sidecar times are per HTTP exchange. They can overlap. Keep their sums
// separate from the union of active work that the viewer actually waited for.
class GatewayActivity {
  responses = 0;
  local = 0;
  calls = 0;
  fresh = 0;
  connect = 0;
  first = 0;
  total = 0;

  record(value: string) {
    const [calls, fresh, connect, first, total] = value.split(" ").map(Number);
    if (fresh > calls || connect + first > total || (!calls && (connect || first))) return;
    this.responses++;
    if (!calls) this.local++;
    this.calls += calls;
    this.fresh += fresh;
    this.connect += connect;
    this.first += first;
    this.total += total;
  }

  header(name: GatewayOperation) {
    const average = this.calls ? this.first / this.calls : 0;
    const ms = (us: number) => (us / 1000).toFixed(1);
    const counts = `responses=${this.responses} local=${this.local} calls=${this.calls} fresh=${this.fresh}`;
    const times = `connect=${ms(this.connect)} first=${ms(this.first)} total=${ms(this.total)}`;
    return `up-${name};dur=${ms(average)};desc="${counts} ${times}"`;
  }
}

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
  private readonly gateway = new Map<GatewayOperation, GatewayActivity>();
  private copies = 0;
  private repeated = 0;
  private joinedFiles = 0;
  private clocks = 0;
  private headerBytes = 0;
  private inheritedClocks = 0;
  private localClocks = 0;

  countCopy(sameFile: boolean) {
    if (sameFile) this.repeated++;
    else this.copies++;
  }

  countJoinedFiles(count: number) {
    this.joinedFiles += count;
  }

  countHeaderRange(bytes: number, first: boolean) {
    this.headerBytes += bytes;
    if (first) this.clocks++;
  }

  countClockHit(inherited: boolean) {
    if (inherited) this.inheritedClocks++;
    else this.localClocks++;
  }

  recordGateway(operation: GatewayOperation, response: Response) {
    const value = response.headers.get("X-Replay-Drive-Timing");
    if (!value || !/^\d{1,4} \d{1,4} \d{1,10} \d{1,10} \d{1,10}$/.test(value)) return;
    const activity = this.gateway.get(operation) ?? new GatewayActivity();
    activity.record(value);
    if (activity.responses) this.gateway.set(operation, activity);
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
    if (this.copies || this.repeated) entries.push(`copies;desc="matched=${this.copies} repeated=${this.repeated}"`);
    if (this.joinedFiles) entries.push(`joined;desc="files=${this.joinedFiles}"`);
    if (this.headerBytes) entries.push(`ranges;desc="clocks=${this.clocks} bytes=${this.headerBytes}"`);
    if (this.inheritedClocks || this.localClocks) {
      entries.push(`clocks;desc="inherited=${this.inheritedClocks} local=${this.localClocks}"`);
    }
    for (const [name, activity] of this.gateway) entries.push(activity.header(name));
    return entries.join(", ");
  }
}

export function timeDrive(operation: Operation) {
  return requests.getStore()?.start(operation);
}

export function countCopy(sameFile: boolean) {
  requests.getStore()?.countCopy(sameFile);
}

export function countJoinedFiles(count: number) {
  requests.getStore()?.countJoinedFiles(count);
}

export function countHeaderRange(bytes: number, first: boolean) {
  requests.getStore()?.countHeaderRange(bytes, first);
}

export function countClockHit(inherited: boolean) {
  requests.getStore()?.countClockHit(inherited);
}

export function recordGateway(operation: GatewayOperation, response: Response) {
  requests.getStore()?.recordGateway(operation, response);
}
