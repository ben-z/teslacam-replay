# These events can contain private paths, IPs and recording names. Emit
# only counts for the application and a relative age in whole seconds.
def count_events:
  .series.count // .count // 1;
def total($name):
  [ .[] | select(.reason == $name) | count_events ] | add // 0;
def observed:
  (.series.lastObservedTime // .lastTimestamp // .eventTime)
  | try (sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601) catch null;

# Match only a start of the same container in the same pod. An event
# series holds its last observation, not a time for each occurrence.
def seconds_from_start($starts):
  . as $probe |
  if .involvedObject.uid and .involvedObject.fieldPath and observed then
    [ $starts[] |
      select(.involvedObject.uid == $probe.involvedObject.uid and
             .involvedObject.fieldPath == $probe.involvedObject.fieldPath) |
      observed | select(. != null and . <= ($probe | observed))
    ] | max | if . != null then ($probe | observed) - . else null end
  else null end;

[ .items[] | select(.involvedObject.kind == "Pod" and (.involvedObject.name | startswith($prefix))) ] |
"Retained pod events: evicted=\(total("Evicted")) notReady=\(total("NodeNotReady")) unhealthy=\(total("Unhealthy")) scheduling=\(total("FailedScheduling")) mount=\(total("FailedMount"))",
([ .[] | select(.reason == "Started") ] as $starts |
 [ .[] | select(.reason == "Unhealthy") |
   {at: observed, offset: seconds_from_start($starts), message: (.message // "")}
 ] |
 def matches($pattern): [ .[] | select(.message | test($pattern; "i")) ] | length;
 def groups(f): [ .[] | select(f) ] | length;
 def age: map(.at) | max | if . == null then -1 else [0, (now - . | floor)] | max end;
 "Retained probe groups=\(length) readiness=\(matches("Readiness probe")) liveness=\(matches("Liveness probe")) refused=\(matches("connection refused")) timeout=\(matches("timed out|timeout|deadline exceeded")) within30s=\(groups(.offset != null and .offset <= 30)) later=\(groups(.offset > 30)) unpaired=\(groups(.offset == null)) newestAgeSeconds=\(age)")
