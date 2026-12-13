import { fetchArchivePreview } from "./api";
import { RecordingArchive } from "./recordingArchive";
import { loadPlayer, parseHash } from "./recordingRoute";

// This module also runs as an independent entry in production. The browser
// evaluates a module URL once, so React and the early load share all requests.
export const recordings = new RecordingArchive();
const host = window as Window & { replayPreview?: Promise<Response | null> };
const preview = host.replayPreview;
delete host.replayPreview;
const route = parseHash();
if (route) {
  recordings.prepareBookmark(route);
  void loadPlayer().catch(() => { /* The player handles import failures. */ });
} else {
  void recordings.start(preview && fetchArchivePreview(preview));
}
