# Meeting AI on a separate EC2

Open `/meeting` on the API hostname for a standalone meeting page. It uses the
existing PeerTask login, lets a user choose a board, enter an idea or meeting
notes, view a plan, and chat with the assistant. Browser speech recognition is
available when supported; the browser converts speech to text before it is sent
to the API. The server does not receive audio files.

The API accepts a user idea or meeting text at `POST /ai/meeting-plan`, and
provides chat at `POST /ai/assistant/chat`. It checks the user's
JWT and board access, then calls this gateway on the AI instance. The gateway
checks a shared bearer token and forwards the request to Ollama on the same
instance. Ollama is never published on a host port.

```text
Flutter -> PeerTask API -> private VPC peering -> gateway:8080 -> Ollama:11434
```

## AWS network

The API EC2 and AI EC2 can be in different AWS accounts. Put both VPCs in the
same Region with non-overlapping CIDRs, create a cross-account VPC peering
connection, accept it from the AI account, and add routes in both VPCs. The
existing API VPC is `10.40.0.0/16` in `ap-southeast-1`. A default AI VPC with
`172.31.0.0/16` does not overlap it; verify the actual CIDR before creating
the peer. Route `172.31.0.0/16` to the peer in the API instance's subnet route
table and `10.40.0.0/16` to the peer in the AI instance's subnet route table.

Create an AI security group that allows TCP 8080 only from the API instance's
private address (`10.40.1.66/32` currently). Keep Ollama's 11434 closed. SSH
is optional when SSM Session Manager is configured. Grant the instance role
`AmazonSSMManagedInstanceCore` so it can be managed without an open SSH port.
If the API instance is recreated and its private address changes, update this
rule and the API route configuration.

## AI instance

Use an x86_64 Linux instance with at least 8 GiB RAM for the suggested
`qwen2.5:3b` model, and enough EBS storage for Docker, the model, and logs
(20 GiB or more). CPU inference is suitable for a small pilot but can be slow
for long transcripts. Install Docker Engine and the Compose plugin, then copy
this directory to the instance. In this directory, create a root-readable
`.env` file:

```dotenv
MEETING_AI_MODEL=qwen2.5:3b
MEETING_AI_TOKEN=<long random secret shared only with the API server>
```

Start the services and download the model:

```bash
docker compose up -d --build
docker compose exec ollama ollama pull qwen2.5:3b
docker compose exec ollama ollama list
```

Keep `.env` out of Git. Docker Compose binds the gateway to host port 8080;
the security group must restrict this port to the API instance. The bearer
token also prevents another host on the peered network from using the model.

## API instance

Set these values in `/etc/peertask.env` for EC2 or in the `peertask-api`
Kubernetes Secret for K3s, then restart the API:

```dotenv
MEETING_AI_URL=http://<AI_PRIVATE_IP>:8080
MEETING_AI_MODEL=qwen2.5:3b
MEETING_AI_TOKEN=<same secret as the AI instance>
```

The existing `OLLAMA_URL` controls the legacy `/ai/generate`, `/ai/chat`, and
`/ai/tags` proxy. It is separate from this meeting planner.

## REST contract

`POST /ai/meeting-plan` requires `Authorization: Bearer <accessToken>` and
board view permission. Body:

```json
{
  "board_id": "00000000-0000-0000-0000-000000000001",
  "transcript": "Lan sẽ hoàn thành bản demo vào thứ Sáu...",
  "language": "vi"
}
```

Use `idea` instead of `transcript` when a user enters an initial concept:

```json
{
  "board_id": "00000000-0000-0000-0000-000000000001",
  "idea": "Tạo ứng dụng quản lý công việc cho nhóm sinh viên",
  "language": "vi"
}
```

Exactly one of `idea` and `transcript` is required, with 1 to 12,000
characters; `language` is `vi` or `en` (default
`vi`). The client can call this route again with the updated transcript during
the meeting. Keep each request within 12,000 characters to fit the model's
context window and the API timeout. Response:

```json
{
  "summary": "Nhóm thống nhất thử bản demo.",
  "decisions": ["Chạy thử với nhóm nhỏ"],
  "action_items": [
    {
      "title": "Chuẩn bị demo",
      "description": "Hoàn thành luồng chính",
      "owner": "Lan",
      "due_date": "",
      "priority": "medium"
    }
  ]
}
```

Unknown owner and due date are empty strings. AI does not create tasks
automatically; a user reviews suggestions and saves selected items through
the existing `/tasks` routes. For an idea, `decisions` remains empty unless
the idea states a decision already made.

`POST /ai/assistant/chat` uses the same JWT and board permission. Body:

```json
{
  "board_id": "00000000-0000-0000-0000-000000000001",
  "messages": [
    { "role": "user", "content": "Ý tưởng này nên bắt đầu thế nào?" }
  ],
  "language": "vi"
}
```

The last message must be from `user`; at most 20 messages are accepted.
The response is `{ "reply": "..." }`. Set `research: true` to search up to
three public Wikipedia articles for the latest question. The response then
also contains `sources` with `title`, `url`, and a short `extract`. The API
provides these source snippets to the model as reference data and returns
the verified links separately, so the client can display them. Source lookup
has a five-second timeout; if it fails, chat still responds with an empty
`sources` list. The client owns chat history and
sends the recent messages on each turn. This server does not record audio or
produce a transcript. Errors use the API's normal JSON shape: 400 invalid input, 401
missing JWT, 403 no board access, 503 AI unavailable, or 502 invalid AI output.
