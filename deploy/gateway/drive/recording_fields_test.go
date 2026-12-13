package drive

import (
	"net/url"
	"strings"
	"testing"
)

func TestRecordingListFields(t *testing.T) {
	const full = "upstream-fields"
	for _, order := range []string{"", "modifiedTime desc", "name", "name desc"} {
		values := url.Values{"orderBy": {order}, "pageToken": {"opaque"}, "q": {"parent"}}
		before := values.Encode()
		got := recordingListFields(values, full)
		if values.Encode() != before {
			t.Fatal("changed the listing query")
		}
		if !strings.HasPrefix(order, "name") {
			if got != full {
				t.Fatal("changed the default listing")
			}
			continue
		}
		fields := make(map[string]bool)
		for _, key := range strings.Split(got, ",") {
			fields[key] = true
		}
		for _, want := range []string{"id", "name", "size", "mimeType", "modifiedTime", "md5Checksum", "resourceKey", "shortcutDetails", "hasThumbnail", "thumbnailVersion"} {
			if !fields[want] {
				t.Errorf("missing %s", want)
			}
		}
		for _, key := range []string{"webViewLink", "webContentLink", "exportLinks"} {
			if fields[key] {
				t.Errorf("unused field %s", key)
			}
		}
	}
}
