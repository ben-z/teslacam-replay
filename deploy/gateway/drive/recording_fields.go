package drive

import "net/url"

// Sorted listings supply Replay's recording index. The gateway builds its
// own media and thumbnail paths. Web viewer URLs and Google Workspace
// exports aren't needed for MP4s, thumbnails, event.json or their folders.
// Preserve the upstream selection for lookups and the unsorted control.
func recordingListFields(values url.Values, standard string) string {
	switch values.Get("orderBy") {
	case "name", "name desc":
		return "id,name,mimeType,size,modifiedTime,md5Checksum,resourceKey,shortcutDetails,hasThumbnail,thumbnailVersion"
	default:
		return standard
	}
}
