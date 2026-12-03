package storage

import (
	"context"
	"fmt"
)

// Notification is one row for the notifications table. SubjectType and SubjectID are both
// empty when the notification points at nothing; the table's CHECKs validate the rest.
type Notification struct {
	UserID, Kind, Title, Body, SubjectType, SubjectID string
}

// InsertNotification stores n. Pass the caller's transaction as q so the notification
// commits (and wakes listeners on ts_notifications) together with the change it reports.
func InsertNotification(ctx context.Context, q Querier, n Notification) error {
	_, err := q.Exec(ctx, `INSERT INTO notifications (user_id, kind, title, body, subject_type, subject_id)
		VALUES ($1, $2, $3, $4, NULLIF($5::text, ''), NULLIF($6::text, '')::uuid)`,
		n.UserID, n.Kind, n.Title, n.Body, n.SubjectType, n.SubjectID)
	if err != nil {
		return fmt.Errorf("storage: insert notification: %w", err)
	}
	return nil
}
