# WorkSphere Background Worker (`apps/worker`)

Dedicated Node.js BullMQ worker process and transactional outbox relay.

- **Status:** Milestone 0 scaffold (implementation begins in Milestone 4).
- **Responsibilities:** Polling/publishing outbox events to BullMQ, idempotent notification delivery, due-date reminders, workflow rule actions, dead-letter queue (DLQ) handling, and graceful shutdown.
