# ADR-HUB-711 — Stream and notification settings layout

Accepted for UI-001. This supersedes the master-switch visibility rule in
[ADR-HUB-634](ADR-HUB-634-notification-settings.md).

Place Streams before Notifications and move "Снятие отметок готовых ответов"
under "Эффект", using the same segmented control style and width. The existing
client-local mode, default and read protocol stay in use. The shared voice input
language follows that row in Streams and retains its server preference.

Keep the notification master switch visible and put the remaining settings in
an initially collapsed "Подробно" disclosure, using the same native disclosure
as "Верхняя панель". Users can inspect their settings even when delivery is
off. The master switch disables edits and browser permission requests while
off, without closing the disclosure or changing any dependent value.

Notification storage, Ocean sounds, delivery and browser permission status
retain their existing owners. Existing preferences need no migration.
