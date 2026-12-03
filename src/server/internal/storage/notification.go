package storage

import (
	"context"
	"fmt"
)

// SubjectType and SubjectID are both empty when there is no subject.
type Notification struct {
	UserID, Kind, Title, Body, SubjectType, SubjectID string
}

// Pass the caller's tx as q so the notification and its NOTIFY commit with the change it reports.
func InsertNotification(ctx context.Context, q Querier, n Notification) error {
	_, err := q.Exec(ctx, `INSERT INTO notifications (user_id, kind, title, body, subject_type, subject_id)
		VALUES ($1, $2, $3, $4, NULLIF($5::text, ''), NULLIF($6::text, '')::uuid)`,
		n.UserID, n.Kind, n.Title, n.Body, n.SubjectType, n.SubjectID)
	if err != nil {
		return fmt.Errorf("storage: insert notification: %w", err)
	}
	return nil
}
