# Agenty offline staging

Use Node 24 in a disposable, empty working directory. Copy the checked-in agenty-simulation.mjs there and run the following commands. No npm install, external services or account setup needed.

```sh
mkdir -p state
node agenty-simulation.mjs
```

The demo uses only synthetic data, an isolated local database and a fixed clock. Rerun to verify idempotent delivery. Keep state/ out of Git. No provider, real inference, customer response or calendar service is enabled.

For a source build use a disposable checkout of agenty-staging. The staging workflow agenty-inbox.yml shows the exact extraction and copying commands for the original Next app overlays, the checked-in plain-text YCloud adapter, inbox sources and SQL checks. The PostgreSQL cluster and identity claims are temporary fixtures. Do not apply these scripts to a live database. Only run the offline source in a disposable directory. Never deploy this simulation.

The script signs synthetic events using public fixture strings. No network, environment, real phone or user input. Separate SQLite files model two tenants. The clock is fixed to Sunday 3 January 2027, 6am Qatar time. The script replays the same events on each run. The persisted transcript should remain unchanged. The tests use fresh directories. To reset, move state/ to a private backup and run again.

The verifier and CRM conversation normalizer, message merger, service facts and booking classifier are shared source. A mock worker writes draft rows, never calls a sender, and simulates a reservation only after explicit confirmation. No Google link, invitation, real AI inference or live user session. The worker runs separately after acceptance. Signing, number checks and a durable transaction precede success for subscribed messages. The stub accepts only synthetic text from reserved North American example numbers. App echoes and human requests pause pending work. Opt-out is sticky. Operator release and renewed consent are intentionally absent.

SQLite file selection models a trusted server binding. It does not authenticate browser users. The separate SQL fixture tests PostgreSQL policies with simulated identities. A deployment needs a reviewed migration and integration with actual account membership, inbox storage, tenant authentication and a durable worker. Never deploy this script or use these fixture values as credentials.
