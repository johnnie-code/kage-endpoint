# kage-endpoint

The MCP endpoint for Kage, Johnnie's mobile harness.

Any MCP-capable client can queue work here and read the result back. The Kage phone
polls for tasks, claims one, runs it, and posts the outcome.

## Connect

- Endpoint: `POST /mcp` (Streamable HTTP, JSON-RPC 2.0)
- Auth: `Authorization: Bearer <KAGE_API_KEY>` (or `X-API-Key`, or `?key=` for clients
  that cannot set headers)
- Health: `GET /health`

## Tools

`kage_ping`, `kage_task_create`, `kage_task_next`, `kage_task_complete`,
`kage_task_status`, `kage_tasks_list`, `kage_device_register`.

## Deploy

Render web service, `npm install` then `node server.js`, environment `KAGE_API_KEY`.
