import { RecordingArchive } from "./recordingArchive";

// This module also runs as an independent entry in production. The browser
// evaluates a module URL once, so React and the early load share all requests.
export const recordings = new RecordingArchive();
if (!location.hash) void recordings.start();
